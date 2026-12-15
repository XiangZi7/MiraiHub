//! 单一回环端口、无状态 Streamable HTTP。只接受原生客户端，禁用跨站请求与连接复用。
use super::{protocol, Service};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    header::{self, HeaderValue},
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use std::{convert::Infallible, sync::Arc, time::Duration};
use tauri::{AppHandle, Manager, Runtime};
use tokio::{
    net::TcpListener,
    sync::{oneshot, Semaphore},
    time::{interval, timeout},
};

type Reply = Response<Full<Bytes>>;
const BODY_LIMIT: usize = 2 * 1024 * 1024;

fn response(status: StatusCode, body: String) -> Reply {
    let mut reply = Response::new(Full::new(Bytes::from(body)));
    *reply.status_mut() = status;
    let headers = reply.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    if status == StatusCode::METHOD_NOT_ALLOWED {
        headers.insert(header::ALLOW, HeaderValue::from_static("POST"));
    }
    if status == StatusCode::UNAUTHORIZED {
        headers.insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    }
    reply
}

async fn request<R: Runtime>(app: &AppHandle<R>, port: u16, req: Request<Incoming>) -> Reply {
    let reject = |status| response(status, String::new());
    let (parts, body) = req.into_parts();
    let headers = parts.headers;
    if parts.uri.path() != "/mcp" || parts.uri.query().is_some() || parts.uri.authority().is_some()
    {
        return reject(StatusCode::NOT_FOUND);
    }
    if headers.contains_key(header::ORIGIN)
        || headers.get(header::HOST).and_then(|v| v.to_str().ok())
            != Some(&format!("127.0.0.1:{port}"))
        || headers.get_all(header::HOST).iter().count() != 1
    {
        return reject(StatusCode::FORBIDDEN);
    }
    if parts.method != Method::POST {
        return reject(StatusCode::METHOD_NOT_ALLOWED);
    }
    let Some(token) = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.as_bytes().strip_prefix(b"Bearer "))
    else {
        return reject(StatusCode::UNAUTHORIZED);
    };
    let service = app.state::<Service>();
    if headers.get_all(header::AUTHORIZATION).iter().count() != 1
        || service.0.lock().await.authenticate(token).is_none()
    {
        return reject(StatusCode::UNAUTHORIZED);
    }
    if headers
        .get("mcp-protocol-version")
        .is_some_and(|v| !protocol::VERSIONS.iter().any(|version| v == *version))
    {
        return reject(StatusCode::BAD_REQUEST);
    }
    let content = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if !content
        .split(';')
        .next()
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"))
    {
        return reject(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    let data = match timeout(
        Duration::from_secs(5),
        Limited::new(body, BODY_LIMIT).collect(),
    )
    .await
    {
        Ok(Ok(collected)) => collected.to_bytes(),
        Ok(Err(_)) => return reject(StatusCode::PAYLOAD_TOO_LARGE),
        Err(_) => return reject(StatusCode::REQUEST_TIMEOUT),
    };
    let Ok(message) = serde_json::from_slice(&data) else {
        return response(
            StatusCode::BAD_REQUEST,
            protocol::error(&serde_json::Value::Null, -32700, "Parse error").to_string(),
        );
    };
    let Some(grant) = service.authorize(app, token).await else {
        return reject(StatusCode::UNAUTHORIZED);
    };
    match protocol::dispatch(app, &grant, message).await {
        None => reject(StatusCode::ACCEPTED),
        Some(json) => response(StatusCode::OK, json.to_string()),
    }
}

/// 限制未完成连接和请求时间，避免慢客户端耗尽本机资源。最后一项授权消失时停止接受新连接。
pub(super) async fn serve<R: Runtime>(
    app: AppHandle<R>,
    listener: TcpListener,
    port: u16,
    mut closed: oneshot::Receiver<()>,
) {
    let capacity = Arc::new(Semaphore::new(16));
    let mut sweep = interval(Duration::from_secs(10));
    loop {
        tokio::select! {
            _ = &mut closed => break,
            _ = sweep.tick() => app.state::<Service>().prune(&app).await,
            connection = listener.accept() => {
                let Ok((stream, addr)) = connection else {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                };
                if !addr.ip().is_loopback() {continue;}
                let Ok(permit) = capacity.clone().try_acquire_owned() else {continue;};
                let app = app.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let handler = service_fn(move |req| {
                        let app = app.clone();
                        async move { Ok::<_, Infallible>(request(&app, port, req).await) }
                    });
                    let connection = http1::Builder::new()
                        .keep_alive(false)
                        .max_buf_size(32 * 1024)
                        .serve_connection(TokioIo::new(stream), handler);
                    let _ = timeout(Duration::from_secs(45), connection).await;
                });
            }
        }
    }
}

//! 复用 XieMemon 自托管账号，连接快照走独立路径。响应体、认证头、请求 URL 均不进入错误消息。
use super::{crypto, Session, User};
use crate::error::{AppError, AppResult, ErrorKind};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{
    header::{CONTENT_TYPE, ETAG, IF_MATCH, IF_NONE_MATCH},
    redirect, Client, Method, RequestBuilder, Response, StatusCode, Url,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::Duration;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Login {
    pub user: User,
    pub token: String,
    pub expires_at: i64,
}

const AVATAR_LIMIT: usize = 384 * 1024;

pub(super) enum AvatarAction {
    Read,
    Upload(String),
    Remove,
}

/// XieMemon 只收发 256 × 256 PNG，校验签名、IHDR 尺寸和结束块，完整解码由服务端执行。
fn valid_avatar(bytes: &[u8]) -> bool {
    bytes.len() <= AVATAR_LIMIT
        && bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x01\0\0\0\x01\0")
        && bytes.ends_with(b"\0\0\0\0IEND\xaeB\x60\x82")
}

/// 规范化服务基地址，允许子路径，仅本机回环地址可使用 HTTP。
pub(super) fn server_url(value: &str) -> AppResult<String> {
    let invalid = || AppError::invalid_input("请输入 HTTPS 服务地址，本机可使用 HTTP");
    let url = Url::parse(value.trim()).map_err(|_| invalid())?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.host_str().is_none()
        || !(url.scheme() == "https" || (url.scheme() == "http" && local))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.as_str().len() > 2048
    {
        return Err(invalid());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

/// 拒绝服务重定向，本机 HTTP 请求也不使用系统代理。
fn client(server: &str) -> AppResult<Client> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut builder = Client::builder()
        .redirect(redirect::Policy::none())
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(30));
    if server.starts_with("http://") {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|_| AppError::internal("无法创建云服务连接"))
}

/// 同时检查响应头和实际接收量，避免分块响应绕过体积限制。
async fn read_limited(mut response: Response, limit: usize) -> AppResult<Vec<u8>> {
    let oversized = || AppError::network("云服务响应超过大小限制");
    if response
        .content_length()
        .is_some_and(|size| size > limit as u64)
    {
        return Err(oversized());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| AppError::network("云服务响应中断"))?
    {
        if bytes.len() + chunk.len() > limit {
            return Err(oversized());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// 账号名和令牌共用后端约定的 ASCII 字符集。
fn is_identifier(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// 注册或登录，保留密码原始空白，并核对服务端返回的身份、过期时间和令牌。
pub(super) async fn sign_in(
    server: &str,
    username: &str,
    password: &str,
    register: bool,
) -> AppResult<Login> {
    if !(3..=32).contains(&username.len()) || !is_identifier(username) {
        return Err(AppError::invalid_input(
            "用户名需为 3 至 32 位英文字母、数字、下划线或短横线",
        ));
    }
    if !(8..=128).contains(&password.chars().count()) {
        return Err(AppError::invalid_input("密码长度需为 8 至 128 个字符"));
    }
    let action = if register { "register" } else { "login" };
    let response = client(server)?
        .post(format!("{server}/api/v1/auth/{action}"))
        .json(&serde_json::json!({"username": username, "password": password}))
        .send()
        .await
        .map_err(|_| AppError::network("无法连接云服务，请检查服务器地址和网络"))?;
    if response.status() != StatusCode::OK {
        return Err(match response.status() {
            StatusCode::UNAUTHORIZED => AppError::new(ErrorKind::Auth, "用户名或密码错误"),
            StatusCode::FORBIDDEN => {
                AppError::invalid_input("服务器未开放注册，请使用已有账号登录")
            }
            StatusCode::CONFLICT => AppError::invalid_input("用户名已被占用"),
            StatusCode::UNPROCESSABLE_ENTITY => {
                AppError::invalid_input("用户名或密码格式不符合要求")
            }
            StatusCode::TOO_MANY_REQUESTS => AppError::network("尝试次数过多，请稍后重试"),
            _ => AppError::network("账号服务暂不可用，请核对服务器地址后重试"),
        });
    }
    let invalid = || AppError::network("服务器返回的登录信息无效");
    let login: Login =
        serde_json::from_slice(&read_limited(response, 16 * 1024).await?).map_err(|_| invalid())?;
    if !login.user.username.eq_ignore_ascii_case(username)
        || login.expires_at <= chrono::Utc::now().timestamp()
        || login.token.len() != 43
        || !is_identifier(&login.token)
    {
        return Err(invalid());
    }
    Ok(login)
}

/// 仅撤销本机令牌，服务端已判定失效也视为退出成功。
pub(super) async fn revoke(server: &str, token: &str) -> AppResult<()> {
    let failed = || AppError::network("未能撤销云端会话");
    let response = client(server)?
        .post(format!("{server}/api/v1/auth/logout"))
        .bearer_auth(token)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|_| failed())?;
    match response.status() {
        StatusCode::NO_CONTENT | StatusCode::UNAUTHORIZED => Ok(()),
        _ => Err(failed()),
    }
}

/// 只接受单个带引号的小写 SHA-256 摘要，禁止将通配符作为更新条件。
pub(super) fn valid_etag(value: &str) -> AppResult<&str> {
    if value
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .is_some_and(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
    {
        return Ok(value);
    }
    Err(AppError::invalid_input("云端连接版本无效，请重新检查"))
}

/// 获取服务端的强版本标识，保留双引号供条件请求直接使用。
fn response_etag(response: &Response) -> AppResult<&str> {
    valid_etag(
        response
            .headers()
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default(),
    )
}

/// 根据实际传输的密文字节计算强版本标识，防止代理修改内容或误报版本。
fn digest(bytes: &[u8]) -> String {
    format!("\"{:x}\"", Sha256::digest(bytes))
}

/// 读写时发现版本冲突，要求界面重新检查，不能把请求当作成功。
fn conflict() -> AppError {
    AppError::new(ErrorKind::Conflict, "云端连接已变更，请重新检查")
}

impl Session {
    /// 使用账号服务的共享头像接口，保存后展示服务端重新编码的图片。
    pub(super) async fn avatar(&self, action: AvatarAction) -> AppResult<Option<String>> {
        let server = &self.account.server;
        let url = format!("{server}/api/v1/auth/avatar");
        let client = client(server)?;
        let invalid = || AppError::invalid_input("头像无效，请换一张图片");
        let unavailable = || AppError::network("头像服务暂不可用，请稍后重试");
        let request = match &action {
            AvatarAction::Read => client.get(url),
            AvatarAction::Remove => client.delete(url),
            AvatarAction::Upload(png) => {
                if png.len() > AVATAR_LIMIT.div_ceil(3) * 4 {
                    return Err(invalid());
                }
                let bytes = STANDARD.decode(png).map_err(|_| invalid())?;
                if !valid_avatar(&bytes) {
                    return Err(invalid());
                }
                client
                    .put(url)
                    .header(CONTENT_TYPE, "image/png")
                    .body(bytes)
            }
        };
        let response = request
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|_| unavailable())?;
        match response.status() {
            StatusCode::NO_CONTENT if !matches!(action, AvatarAction::Upload(_)) => Ok(None),
            StatusCode::OK if !matches!(action, AvatarAction::Remove) => {
                let bytes = read_limited(response, AVATAR_LIMIT).await?;
                if !valid_avatar(&bytes) {
                    return Err(unavailable());
                }
                Ok(Some(STANDARD.encode(bytes)))
            }
            StatusCode::UNAUTHORIZED => {
                Err(AppError::new(ErrorKind::Auth, "登录已失效，请重新登录"))
            }
            StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => {
                Err(AppError::network("当前服务器尚未支持头像，请更新服务端"))
            }
            StatusCode::PAYLOAD_TOO_LARGE
            | StatusCode::UNSUPPORTED_MEDIA_TYPE
            | StatusCode::UNPROCESSABLE_ENTITY => Err(invalid()),
            _ => Err(unavailable()),
        }
    }

    /// 使用同一份受系统保护的基地址和令牌，调用方不能单独更换请求目标。
    fn request(&self, method: Method) -> AppResult<RequestBuilder> {
        let server = &self.account.server;
        Ok(client(server)?
            .request(method, format!("{server}/api/v1/miraihub/connections"))
            .bearer_auth(&self.token))
    }

    /// 统一处理快照接口状态，区分失效、冲突及可重试的临时故障。
    async fn send(request: RequestBuilder, expected: StatusCode) -> AppResult<Response> {
        let response = request
            .send()
            .await
            .map_err(|_| AppError::network("无法连接云服务，请检查服务器地址和网络"))?;
        match response.status() {
            status if status == expected => Ok(response),
            // 原版 XieMemon 没有此路由时也返回 404，只有新服务的明确标识才表示无快照。
            StatusCode::NOT_FOUND
                if response
                    .headers()
                    .get("X-MiraiHub-Sync")
                    .is_some_and(|v| v == "1") =>
            {
                Ok(response)
            }
            StatusCode::NOT_FOUND => Err(AppError::network(
                "当前服务器未启用 MiraiHub 连接同步，请检查服务版本和代理配置",
            )),
            StatusCode::UNAUTHORIZED => {
                Err(AppError::new(ErrorKind::Auth, "登录已失效，请重新登录"))
            }
            StatusCode::PRECONDITION_FAILED => Err(conflict()),
            StatusCode::PAYLOAD_TOO_LARGE => {
                Err(AppError::invalid_input("连接快照超过服务器大小限制"))
            }
            _ => Err(AppError::network("云端连接服务暂不可用，请稍后重试")),
        }
    }

    /// 查询已登录账号的快照版本，缺少快照时允许首次创建。
    pub(super) async fn head(&self) -> AppResult<Option<String>> {
        let response = Self::send(self.request(Method::HEAD)?, StatusCode::OK).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        Ok(Some(response_etag(&response)?.to_owned()))
    }

    /// 校验请求条件、返回版本及实际密文摘要三者一致后再解密。
    pub(super) async fn download(&self, etag: &str) -> AppResult<String> {
        let request = self
            .request(Method::GET)?
            .header(IF_MATCH, valid_etag(etag)?);
        let response = Self::send(request, StatusCode::OK).await?;
        if response.status() == StatusCode::NOT_FOUND || response_etag(&response)? != etag {
            return Err(conflict());
        }
        let bytes = read_limited(response, crypto::MAX_BYTES).await?;
        if digest(&bytes) != etag {
            return Err(AppError::network("云端连接快照校验失败"));
        }
        crypto::decrypt(&self.key, &bytes)
    }

    /// 仅在服务端确认写入版本与上传内容匹配时才向界面报告成功。
    pub(super) async fn upload(&self, etag: Option<&str>, content: &str) -> AppResult<String> {
        let request = self
            .request(Method::PUT)?
            .header(CONTENT_TYPE, "application/octet-stream");
        let request = match etag {
            Some(etag) => request.header(IF_MATCH, valid_etag(etag)?),
            None => request.header(IF_NONE_MATCH, "*"),
        };
        let ciphertext = crypto::encrypt(&self.key, content)?;
        let expected = digest(&ciphertext);
        let response = Self::send(request.body(ciphertext), StatusCode::NO_CONTENT).await?;
        if response.status() == StatusCode::NOT_FOUND || response_etag(&response)? != expected {
            return Err(conflict());
        }
        Ok(expected)
    }
}

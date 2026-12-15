//! 云账号与连接同步。工作台和设置窗口共用一个加密会话，令牌和密钥不经过 IPC。
mod crypto;
mod transport;

use crate::{
    backup::write_archive,
    error::{AppError, AppResult, ErrorKind},
    platform::secure_storage::protect,
};
use serde::{Deserialize, Serialize};
use std::{
    future::Future,
    io::ErrorKind as IoErrorKind,
    path::{Path, PathBuf},
};
use tauri::{Manager, WebviewWindow};
use tokio::sync::Mutex;
use transport::AvatarAction;

// 读写会话和使用该会话发送请求共用一把锁，避免旧请求在切换账号后清除新会话。
static ACCOUNT_LOCK: Mutex<()> = Mutex::const_new(());

#[derive(Serialize, Deserialize)]
struct User {
    id: String,
    username: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    server: String,
    user: User,
    expires_at: i64,
}

#[derive(Serialize, Deserialize)]
struct Session {
    account: Account,
    token: String,
    key: [u8; 32],
}

/// 仅主工作台和设置窗口能配置云服务、管理账号及同步连接。
fn check_window(window: &WebviewWindow) -> AppResult<()> {
    if !matches!(window.label(), "main" | "settings") {
        return Err(AppError::invalid_input("请在主窗口或设置窗口使用云同步"));
    }
    Ok(())
}

/// 保存手动填写的基地址前做本地校验，不连接服务器，也不改变现有会话。
#[tauri::command]
pub fn cloud_server_url(window: WebviewWindow, server: String) -> AppResult<String> {
    check_window(&window)?;
    transport::server_url(&server)
}

/// 获取当前应用的会话文件路径，开发环境沿用独立的应用目录。
fn session_path(window: &WebviewWindow) -> AppResult<PathBuf> {
    check_window(window)?;
    window
        .path()
        .app_data_dir()
        .map(|dir| dir.join("cloud-session-v1.bin"))
        .map_err(|_| AppError::internal("无法定位云账号目录"))
}

/// 将服务器地址与令牌、密钥一并用系统凭据保护，临时文件只包含密文。
fn save(path: &Path, session: &Session) -> AppResult<()> {
    let mut plain =
        serde_json::to_vec(session).map_err(|_| AppError::internal("无法编码云账号信息"))?;
    let encrypted = protect(&plain, true);
    plain.fill(0);
    let bytes = encrypted?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    write_archive(path, &bytes)
}

/// 从系统保护的文件恢复账号，登录已过期时删除文件而非继续携带失效令牌。
async fn load(path: &Path) -> AppResult<Option<Session>> {
    let path = path.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == IoErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let mut plain = protect(&bytes, false)?;
        let decoded = serde_json::from_slice::<Session>(&plain);
        plain.fill(0);
        let session = decoded.map_err(|_| AppError::internal("本机云账号信息已损坏"))?;
        if session.account.expires_at <= chrono::Utc::now().timestamp() {
            std::fs::remove_file(path)?;
            return Ok(None);
        }
        Ok(Some(session))
    })
    .await
    .map_err(|_| AppError::internal("无法读取云账号信息"))?
}

/// 本地读取登录状态，网络中断不影响当前身份，联网同步时再由服务端验证。
#[tauri::command]
pub async fn cloud_session(window: WebviewWindow) -> AppResult<Option<Account>> {
    let path = session_path(&window)?;
    let _guard = ACCOUNT_LOCK.lock().await;
    Ok(load(&path).await?.map(|session| session.account))
}

/// 登录和注册共享账号校验及持久化过程；密钥派生和系统加密放到阻塞线程池运行。
#[tauri::command]
pub async fn cloud_login(
    window: WebviewWindow,
    server: String,
    username: String,
    password: String,
    register: bool,
) -> AppResult<Account> {
    let path = session_path(&window)?;
    let _guard = ACCOUNT_LOCK.lock().await;
    if load(&path).await?.is_some() {
        return Err(AppError::invalid_input("请先退出当前账号"));
    }
    let server = transport::server_url(&server)?;
    let login = transport::sign_in(&server, username.trim(), &password, register).await?;
    let token = login.token;
    let account = Account {
        server: server.clone(),
        user: login.user,
        expires_at: login.expires_at,
    };
    let saved_token = token.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let key = crypto::derive_key(&password, &account.user.id)?;
        let session = Session {
            account,
            token: saved_token,
            key,
        };
        save(&path, &session)?;
        Ok(session.account)
    })
    .await
    .unwrap_or_else(|_| Err(AppError::internal("无法保存云账号信息")));
    if result.is_err() {
        // 本机没有成功保存凭据时，不在服务端留下无人持有的新会话。
        let _ = transport::revoke(&server, &token).await;
    }
    result
}

/// 优先删除本机令牌，网络故障或系统密钥不可用时仍允许从此设备退出。
#[tauri::command]
pub async fn cloud_logout(window: WebviewWindow) -> AppResult<()> {
    let path = session_path(&window)?;
    let _guard = ACCOUNT_LOCK.lock().await;
    let loaded = load(&path).await;
    if matches!(loaded, Ok(None)) {
        return Ok(());
    }
    tokio::fs::remove_file(path).await?;
    if let Ok(Some(session)) = loaded {
        if transport::revoke(&session.account.server, &session.token)
            .await
            .is_ok()
        {
            return Ok(());
        }
    }
    Err(AppError::network("已从本机退出，未能确认云端会话已撤销"))
}

/// 头像操作只使用系统保存的会话。界面传来的服务地址和用户 ID 用于拦截切换账号前的操作。
async fn avatar_session(path: &Path, server: &str, user_id: &str) -> AppResult<Session> {
    load(path)
        .await?
        .filter(|session| session.account.server == server && session.account.user.id == user_id)
        .ok_or_else(|| AppError::new(ErrorKind::Auth, "登录已更改，请重新检查账号"))
}

/// 头像读取不改变登录状态，取出凭据即释放锁，避免慢请求阻塞连接同步和退出。
#[tauri::command]
pub async fn cloud_avatar(
    window: WebviewWindow,
    server: String,
    user_id: String,
) -> AppResult<Option<String>> {
    let path = session_path(&window)?;
    let session = {
        let _guard = ACCOUNT_LOCK.lock().await;
        avatar_session(&path, &server, &user_id).await?
    };
    session.avatar(AvatarAction::Read).await
}

/// 上传头像或恢复默认头像，写入期间防止其他窗口切换账号。
#[tauri::command]
pub async fn cloud_save_avatar(
    window: WebviewWindow,
    server: String,
    user_id: String,
    png: Option<String>,
) -> AppResult<Option<String>> {
    let path = session_path(&window)?;
    let _guard = ACCOUNT_LOCK.lock().await;
    let session = avatar_session(&path, &server, &user_id).await?;
    session
        .avatar(png.map_or(AvatarAction::Remove, AvatarAction::Upload))
        .await
}

/// 每次同步先核对发起操作的账号。只有服务端明确返回 401 才清理本机登录。
async fn with_session<T, F: Future<Output = AppResult<T>>>(
    path: &Path,
    user_id: &str,
    action: impl FnOnce(Session) -> F,
) -> AppResult<T> {
    let _guard = ACCOUNT_LOCK.lock().await;
    let session = load(path)
        .await?
        .filter(|session| session.account.user.id == user_id)
        .ok_or_else(|| AppError::new(ErrorKind::Auth, "登录已更改，请重新检查账号"))?;
    let result = action(session).await;
    if matches!(&result, Err(error) if matches!(error.kind, ErrorKind::Auth)) {
        tokio::fs::remove_file(path).await?;
    }
    result
}

/// 只检查云端版本，尚未创建快照时返回空值。
#[tauri::command]
pub async fn cloud_head(window: WebviewWindow, user_id: String) -> AppResult<Option<String>> {
    with_session(&session_path(&window)?, &user_id, |session| async move {
        session.head().await
    })
    .await
}

/// 按已检查的版本下载并解密，拒绝预览之后发生的远端变动。
#[tauri::command]
pub async fn cloud_download(
    window: WebviewWindow,
    user_id: String,
    etag: String,
) -> AppResult<String> {
    with_session(&session_path(&window)?, &user_id, |session| async move {
        session.download(&etag).await
    })
    .await
}

/// 上传加密连接快照；没有版本时只允许首次创建。
#[tauri::command]
pub async fn cloud_upload(
    window: WebviewWindow,
    user_id: String,
    etag: Option<String>,
    content: String,
) -> AppResult<String> {
    with_session(&session_path(&window)?, &user_id, |session| async move {
        session.upload(etag.as_deref(), &content).await
    })
    .await
}

#[cfg(test)]
mod tests;

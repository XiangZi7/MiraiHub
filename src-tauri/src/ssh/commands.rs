//! SSH 的 Tauri 命令层。
//!
//! 这一层只做三件事：取托管状态、转调业务层、把 `SshError` 转成 `AppError`。
//! 任何实际逻辑都不该写在这里 —— 命令函数难以单独测试，
//! 逻辑放在 session/keys/manager 里才能被 `cargo test` 覆盖。

use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, State};

use crate::error::{AppError, AppResult, ErrorKind};

use super::completion::{self, ShellSuggestion};
use super::error::SshError;
use super::files::{DirectoryListing, RemoteTrashEntry};
use super::manager::SessionManager;
use super::models::{
    CommandOutput, DownloadFileRequest, GenerateKeyRequest, PtyOptions, RemoteCopyRequest,
    SessionInfo, SshConfig, SshKeyInfo, UploadFileRequest,
};
use super::stats::SystemStats;
use super::transfers::TransferManager;
use super::{events, files, keys, stats};

/// 建立连接，返回会话 id。
#[tauri::command]
pub async fn ssh_connect(
    app: AppHandle,
    manager: State<'_, SessionManager>,
    config: SshConfig,
    request_id: Option<String>,
) -> AppResult<String> {
    // 让主机密钥确认、二次验证能弹到主窗口，也供死会话清理推送断线原因
    super::prompt::install(&app);
    Ok(if let Some(request_id) = request_id {
        manager.connect_report(config, app, request_id).await?
    } else {
        manager.connect(config).await?
    })
}

/// 断开会话。
#[tauri::command]
pub async fn ssh_disconnect(
    tunnels: State<'_, super::tunnels::TunnelManager>,
    manager: State<'_, SessionManager>,
    session_id: String,
) -> AppResult<()> {
    tunnels.stop_session(&session_id).await;
    Ok(manager.disconnect(&session_id).await?)
}

/// 列出活跃会话。
#[tauri::command]
pub async fn ssh_list_sessions(manager: State<'_, SessionManager>) -> AppResult<Vec<SessionInfo>> {
    Ok(manager.list().await)
}

/// 打开交互式 shell。远端输出经 `on_output` 通道以原始字节推给发起调用的窗口。
#[tauri::command]
pub async fn ssh_open_shell(
    app: AppHandle,
    manager: State<'_, SessionManager>,
    session_id: String,
    pty: PtyOptions,
    on_output: Channel<InvokeResponseBody>,
) -> AppResult<()> {
    let session = manager.get(&session_id).await?;
    session.open_shell(app.clone(), pty, on_output).await?;

    // shell 就绪后再报 connected：前端据此才开始接收输出、允许输入
    events::emit_status(&app, events::StatusEvent::connected(&session_id));

    Ok(())
}

/// 向 shell 写入用户输入。
#[tauri::command]
pub async fn ssh_write(
    manager: State<'_, SessionManager>,
    session_id: String,
    data: String,
) -> AppResult<()> {
    let session = manager.get(&session_id).await?;
    session.write(data.as_bytes()).await?;
    Ok(())
}

/// 同步终端尺寸。
#[tauri::command]
pub async fn ssh_resize(
    manager: State<'_, SessionManager>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> AppResult<()> {
    let session = manager.get(&session_id).await?;
    session.resize(cols, rows).await?;
    Ok(())
}

/// 执行单条命令并返回结果；`timeout_secs` 缺省为 30 秒，最长 1 小时。
#[tauri::command]
pub async fn ssh_exec(
    manager: State<'_, SessionManager>,
    session_id: String,
    command: String,
    timeout_secs: Option<u64>,
) -> AppResult<CommandOutput> {
    let session = manager.get(&session_id).await?;
    let limit = timeout_secs
        .map(|secs| std::time::Duration::from_secs(secs.clamp(1, 3600)))
        .unwrap_or(super::session::DEFAULT_EXEC_TIMEOUT);
    Ok(session.exec_timeout(&command, limit).await?)
}

/// 根据当前输入行返回命令与远端路径候选。
#[tauri::command]
pub async fn ssh_complete_shell(
    manager: State<'_, SessionManager>,
    session_id: String,
    line: String,
    cwd: String,
) -> AppResult<Vec<ShellSuggestion>> {
    let session = manager.get(&session_id).await?;
    Ok(completion::suggestions(&session, &line, &cwd).await?)
}

/// 采集远端系统指标。
///
/// 每次调用会在远端 sleep 1 秒做两次采样（CPU/网络速率需要差值），
/// 所以前端的轮询间隔不要短于 3 秒。
#[tauri::command]
pub async fn ssh_system_stats(
    manager: State<'_, SessionManager>,
    session_id: String,
) -> AppResult<SystemStats> {
    let session = manager.get(&session_id).await?;
    Ok(stats::collect(&session).await?)
}

/// 列出远端目录。path 传空表示家目录。
#[tauri::command]
pub async fn ssh_list_directory(
    manager: State<'_, SessionManager>,
    session_id: String,
    path: String,
) -> AppResult<DirectoryListing> {
    let session = manager.get(&session_id).await?;
    Ok(files::list_directory(&session, &path).await?)
}

#[tauri::command]
pub async fn ssh_path_exists(
    manager: State<'_, SessionManager>,
    session_id: String,
    path: String,
) -> AppResult<bool> {
    let session = manager.get(&session_id).await?;
    Ok(files::path_exists(&session, &path).await?)
}

#[tauri::command]
pub async fn ssh_create_path(
    manager: State<'_, SessionManager>,
    session_id: String,
    directory: String,
    name: String,
    is_directory: bool,
) -> AppResult<()> {
    let session = manager.get(&session_id).await?;
    Ok(files::create_path(&session, &directory, &name, is_directory).await?)
}

#[tauri::command]
pub async fn ssh_rename_path(
    manager: State<'_, SessionManager>,
    session_id: String,
    old_path: String,
    new_path: String,
) -> AppResult<()> {
    let session = manager.get(&session_id).await?;
    Ok(files::rename_path(&session, &old_path, &new_path).await?)
}

/// 将远端目录项移动到回收站；失败时保留原项或已写入的恢复记录。
#[tauri::command]
pub async fn ssh_trash_path(
    manager: State<'_, SessionManager>,
    session_id: String,
    path: String,
    trash_directory: Option<String>,
) -> AppResult<RemoteTrashEntry> {
    let session = manager.get(&session_id).await?;
    Ok(files::trash_path(&session, &path, trash_directory.as_deref()).await?)
}

/// 读取这个 SSH 帐户的回收站；不存在的目录视为空回收站。
#[tauri::command]
pub async fn ssh_list_trash(
    manager: State<'_, SessionManager>,
    session_id: String,
    trash_directory: Option<String>,
) -> AppResult<Vec<RemoteTrashEntry>> {
    let session = manager.get(&session_id).await?;
    Ok(files::list_trash(&session, trash_directory.as_deref()).await?)
}

/// 按记录还原到原路径，重名冲突交给前端保留项目并提示。
#[tauri::command]
pub async fn ssh_restore_trash(
    manager: State<'_, SessionManager>,
    session_id: String,
    id: String,
    trash_directory: Option<String>,
) -> AppResult<String> {
    let session = manager.get(&session_id).await?;
    files::restore_trash(&session, &id, trash_directory.as_deref())
        .await
        .map_err(|error| match error {
            SshError::RemoteFileExists(_) => AppError::new(ErrorKind::Conflict, error.to_string()),
            other => other.into(),
        })
}

#[tauri::command]
pub async fn ssh_delete_path(
    manager: State<'_, SessionManager>,
    session_id: String,
    path: String,
    is_directory: bool,
) -> AppResult<()> {
    let session = manager.get(&session_id).await?;
    Ok(files::delete_path(&session, &path, is_directory).await?)
}

/// 递归删除远端目录，返回删除的项目数。
#[tauri::command]
pub async fn ssh_delete_tree(
    manager: State<'_, SessionManager>,
    session_id: String,
    path: String,
) -> AppResult<u64> {
    let session = manager.get(&session_id).await?;
    Ok(files::delete_tree(&session, &path).await?)
}

/// 修改远端权限位，目录可选递归应用到子项，返回修改的项目数。
#[tauri::command]
pub async fn ssh_chmod_path(
    manager: State<'_, SessionManager>,
    session_id: String,
    path: String,
    mode: u32,
    recursive: bool,
) -> AppResult<u64> {
    let session = manager.get(&session_id).await?;
    Ok(files::chmod_path(&session, &path, mode, recursive).await?)
}

/// 文件菜单的复制到目录操作，使用独立 SFTP 通道保留当前终端和 Agent。
#[tauri::command]
pub async fn ssh_copy_path(
    manager: State<'_, SessionManager>,
    session_id: String,
    source: String,
    destination: String,
) -> AppResult<()> {
    let session = manager.get(&session_id).await?;
    Ok(files::copy_path(&session, &source, &destination).await?)
}

/// 在已连接的 SSH 会话间或同一会话内复制，返回最终保存的远端路径。
#[tauri::command]
pub async fn ssh_copy_between_sessions(
    app: AppHandle,
    manager: State<'_, SessionManager>,
    transfers: State<'_, TransferManager>,
    request: RemoteCopyRequest,
) -> AppResult<String> {
    let source = manager.get(&request.source_session_id).await?;
    let target = manager.get(&request.target_session_id).await?;
    Ok(files::copy_between_sessions(&app, &source, &target, &transfers, &request).await?)
}

#[tauri::command]
pub async fn ssh_upload_file(
    app: AppHandle,
    manager: State<'_, SessionManager>,
    transfers: State<'_, TransferManager>,
    request: UploadFileRequest,
) -> AppResult<String> {
    let session = manager.get(&request.session_id).await?;
    let result = files::upload_file(&app, &session, &transfers, &request).await;

    match &result {
        Ok(_) => events::emit_transfer(
            &app,
            events::TransferEvent::completed(&request.task_id, None),
        ),
        Err(super::error::SshError::TransferCancelled) => events::emit_transfer(
            &app,
            events::TransferEvent::status(&request.task_id, "cancelled"),
        ),
        Err(error) => events::emit_transfer(
            &app,
            events::TransferEvent::failed(&request.task_id, error.to_string()),
        ),
    }

    Ok(result?)
}

#[tauri::command]
pub async fn ssh_download_file(
    app: AppHandle,
    manager: State<'_, SessionManager>,
    transfers: State<'_, TransferManager>,
    request: DownloadFileRequest,
) -> AppResult<String> {
    let session = manager.get(&request.session_id).await?;
    let result = files::download_file(&app, &session, &transfers, &request).await;

    match &result {
        Ok(path) => events::emit_transfer(
            &app,
            events::TransferEvent::completed(&request.task_id, Some(path.clone())),
        ),
        Err(super::error::SshError::TransferCancelled) => events::emit_transfer(
            &app,
            events::TransferEvent::status(&request.task_id, "cancelled"),
        ),
        Err(error) => events::emit_transfer(
            &app,
            events::TransferEvent::failed(&request.task_id, error.to_string()),
        ),
    }

    Ok(result?)
}

#[tauri::command]
pub async fn ssh_pause_transfer(
    app: AppHandle,
    transfers: State<'_, TransferManager>,
    task_id: String,
) -> AppResult<()> {
    transfers.pause(&task_id).await?;
    events::emit_transfer(&app, events::TransferEvent::status(task_id, "paused"));
    Ok(())
}

#[tauri::command]
pub async fn ssh_resume_transfer(
    app: AppHandle,
    transfers: State<'_, TransferManager>,
    task_id: String,
) -> AppResult<()> {
    transfers.resume(&task_id).await?;
    events::emit_transfer(&app, events::TransferEvent::status(task_id, "running"));
    Ok(())
}

#[tauri::command]
pub async fn ssh_cancel_transfer(
    app: AppHandle,
    transfers: State<'_, TransferManager>,
    task_id: String,
) -> AppResult<()> {
    transfers.cancel(&task_id).await?;
    events::emit_transfer(&app, events::TransferEvent::status(task_id, "cancelled"));
    Ok(())
}

/// 扫描 ~/.ssh 下的密钥。
///
/// 文件 IO 是阻塞的，丢到 blocking 线程池，不占用 async 运行时的工作线程。
#[tauri::command]
pub async fn ssh_list_keys() -> AppResult<Vec<SshKeyInfo>> {
    let result = tauri::async_runtime::spawn_blocking(keys::list_keys)
        .await
        .map_err(|err| crate::error::AppError::internal(format!("扫描密钥任务失败：{err}")))?;

    Ok(result?)
}

/// 生成新密钥。
#[tauri::command]
pub async fn ssh_generate_key(request: GenerateKeyRequest) -> AppResult<SshKeyInfo> {
    let result = tauri::async_runtime::spawn_blocking(move || keys::generate_key(&request))
        .await
        .map_err(|err| crate::error::AppError::internal(format!("生成密钥任务失败：{err}")))?;

    Ok(result?)
}

/// 删除密钥对。
#[tauri::command]
pub async fn ssh_delete_key(key_id: String) -> AppResult<()> {
    let result = tauri::async_runtime::spawn_blocking(move || keys::delete_key(&key_id))
        .await
        .map_err(|err| crate::error::AppError::internal(format!("删除密钥任务失败：{err}")))?;

    Ok(result?)
}

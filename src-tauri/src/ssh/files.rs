//! 远端文件浏览。
//!
//! 列目录沿用 `ls -lA`，上传、下载与变更操作走独立 SFTP 通道。

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use futures_util::{stream, StreamExt, TryStreamExt};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use serde::{Deserialize, Serialize};
use std::io::SeekFrom;
use tauri::AppHandle;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::Semaphore;

use super::error::{SshError, SshResult};
use super::events::{emit_transfer, TransferEvent};
use super::models::{DownloadFileRequest, RemoteCopyRequest, UploadFileRequest};
use super::session::SshSession;
use super::shell::quote;
use super::transfers::{TransferControl, TransferManager};
use super::upload_plan::{build_upload_plan, run_upload_jobs, UploadEntry};

mod remote_copy;
pub use remote_copy::copy_between_sessions;
mod directory_transfer;
mod trash;
pub use trash::{list_trash, restore_trash, trash_path, RemoteTrashEntry};
#[cfg(test)]
mod sftp_test;

fn transfer_buffer_size(size_kb: usize) -> usize {
    size_kb.clamp(32, 256) * 1024
}

/// 上传时本地一次读取的字节数。SFTP 数据包由 russh-sftp 按服务器上限自动切分并流水线发送，
/// 本地读得更大只会减少磁盘往返，不会产生超限的数据包。
fn upload_buffer_size(size_kb: usize) -> usize {
    transfer_buffer_size(size_kb) * 4
}

/// 上传前探测与建目录时并行发起的元数据请求数。
const METADATA_CONCURRENCY: usize = 32;
/// 单个上传任务最多使用的 SFTP 通道数。
///
/// 服务器按通道分配流控窗口（OpenSSH 默认 2 MB），一条通道的吞吐被“窗口 ÷ 往返延迟”封顶；
/// 多开几条通道能把带宽叠加起来。实际数量还受 SSH 连接共享的传输通道额度约束。
const MAX_UPLOAD_CHANNELS: usize = 4;
/// Bound queued writes on each channel, including when optional channels are unavailable.
const UPLOADS_PER_CHANNEL: usize = 3;

/// 目录项类型。前端据此选图标，也决定双击是进目录还是打开文件。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileKind {
    Directory,
    File,
    Symlink,
    /// 设备、管道、套接字等
    Other,
}

/// 一个目录项。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFile {
    /// 绝对路径，同时作为列表 key
    pub path: String,
    pub name: String,
    pub kind: FileKind,
    /// 字节数。目录的大小没有展示意义，但仍如实返回
    pub size: u64,
    /// 修改时间，Unix 毫秒
    pub modified_at: i64,
    /// 权限位，如 `rwxr-xr-x`
    pub permissions: String,
    pub owner: String,
    pub group: String,
    /// 符号链接指向的目标，仅 kind = symlink 时有值
    pub link_target: Option<String>,
}

/// 一次列目录的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListing {
    /// 规范化后的绝对路径（`~` 已展开，`..` 已解析）
    pub path: String,
    pub entries: Vec<RemoteFile>,
}

/// 列出远端目录。
///
/// `path` 传空表示用户家目录。
pub async fn list_directory(session: &SshSession, path: &str) -> SshResult<DirectoryListing> {
    let target = if path.trim().is_empty() { "~" } else { path };

    // 先 cd 再 pwd：一次 exec 同时拿到规范化路径与目录内容，
    // 且 cd 失败时立刻退出，不会在错误的目录上执行 ls。
    //
    // ~ 不能加引号，否则 shell 不做展开，会当成名为 "~" 的目录。
    // 其余路径一律引号包裹，见 shell::quote 的说明。
    let quoted = if target == "~" {
        "~".to_owned()
    } else if let Some(relative) = target.strip_prefix("~/") {
        // 只让固定的 `$HOME` 展开，后面的用户路径仍按字面量转义。
        format!("$HOME/{}", quote(relative))
    } else {
        quote(target)
    };

    // --time-style 固定成 ISO 长格式：ls 默认按 locale 和文件新旧
    // 输出两种不同格式（半年内带时间不带年，半年外带年不带时间），没法统一解析
    // fallback 只包住 ls：如果 cd 失败，整条命令必须失败。
    // 写成 `cd && pwd && ls || ls` 会在 cd 失败时去默认目录执行 fallback，
    // 前端最终看到的是一份来自错误目录、还把首个文件名当路径的伪成功结果。
    let command = format!(
        "cd {quoted} && {{ pwd; LC_ALL=C ls -lA --time-style=full-iso 2>/dev/null || \
         LC_ALL=C ls -lA; }}"
    );

    let output = session.exec(&command).await?;

    if output.exit_code.unwrap_or(0) != 0 {
        let reason = output.stderr.trim();
        let reason = if reason.is_empty() {
            format!("无法打开目录 {target}")
        } else {
            reason.to_owned()
        };

        return Err(SshError::InvalidInput(reason));
    }

    Ok(parse_listing(&output.stdout))
}

/// 查询同名路径是否存在，悬空软链也属于需要保护的目标。
pub async fn path_exists(session: &SshSession, path: &str) -> SshResult<bool> {
    validate_remote_path(path)?;
    let sftp = session.open_sftp().await?;
    match sftp.symlink_metadata(path).await {
        Ok(_) => Ok(true),
        Err(error) if is_missing(&error) => Ok(false),
        Err(error) => Err(sftp_error(error)),
    }
}

/// Create one file or folder in the selected remote directory.
pub async fn create_path(
    session: &SshSession,
    directory: &str,
    name: &str,
    is_directory: bool,
) -> SshResult<()> {
    let path = create_child_path(directory, name)?;
    let sftp = session.open_sftp().await?;
    if sftp.try_exists(&path).await.map_err(sftp_error)? {
        return Err(SshError::RemoteFileExists(path));
    }
    if is_directory {
        sftp.create_dir(&path).await.map_err(sftp_error)?;
    } else {
        let mut attrs = FileAttributes::empty();
        attrs.permissions = Some(0o644);
        let mut file = sftp
            .open_with_flags_and_attributes(
                &path,
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                attrs,
            )
            .await
            .map_err(sftp_error)?;
        file.shutdown().await?;
    }
    Ok(())
}

fn create_child_path(directory: &str, name: &str) -> SshResult<String> {
    validate_remote_path(directory)?;
    if !directory.starts_with('/')
        || name.is_empty()
        || matches!(name, "." | "..")
        || name.contains(['/', '\\', '\0'])
        || name.chars().any(char::is_control)
    {
        return Err(SshError::InvalidInput(
            "请输入有效的文件或文件夹名称".into(),
        ));
    }
    Ok(format!("{}/{}", directory.trim_end_matches('/'), name))
}

/// 重命名远端文件或目录。
pub async fn rename_path(session: &SshSession, old_path: &str, new_path: &str) -> SshResult<()> {
    validate_remote_path(old_path)?;
    validate_remote_path(new_path)?;
    if old_path == new_path {
        return Ok(());
    }

    let sftp = session.open_sftp().await?;
    if sftp.try_exists(new_path).await.map_err(sftp_error)? {
        return Err(SshError::RemoteFileExists(new_path.to_owned()));
    }
    sftp.rename(old_path, new_path).await.map_err(sftp_error)
}

/// 兼容独立复制入口，也通过临时名称提交完整的目录或文件。
pub async fn copy_path(session: &SshSession, source: &str, destination: &str) -> SshResult<()> {
    validate_tree_root(source)?;
    validate_tree_root(destination)?;
    let request = RemoteCopyRequest {
        source_session_id: session.id().to_owned(),
        target_session_id: session.id().to_owned(),
        task_id: "remote-copy".into(),
        source: source.into(),
        destination: destination.into(),
        auto_rename: false,
        overwrite: false,
        move_source: false,
        buffer_size_kb: 128,
    };
    let manager = TransferManager::new();
    let control = manager.begin(&request.task_id, 0).await?;
    let sftp = session.open_sftp().await?;
    let result = remote_copy::copy_tree(&sftp, &sftp, &request, true, &control, |_, _| {}).await;
    let _ = sftp.close().await;
    result.map(|_| ())
}

/// 规范化后的目录不允许复制到自身或子目录，避免把新建目标再次纳入复制。
fn validate_copy_destination(source: &str, destination: &str) -> SshResult<()> {
    let source = source.trim_end_matches('/');
    if destination == source || destination.starts_with(&format!("{source}/")) {
        return Err(SshError::InvalidInput(
            "不能将目录移动或复制到自身或其子目录".into(),
        ));
    }
    Ok(())
}

/// 删除远端文件、软链或空目录。目录非空时由服务器返回明确错误，避免误递归删除。
pub async fn delete_path(session: &SshSession, path: &str, is_directory: bool) -> SshResult<()> {
    validate_remote_path(path)?;
    let sftp = session.open_sftp().await?;
    if is_directory {
        sftp.remove_dir(path).await.map_err(sftp_error)
    } else {
        sftp.remove_file(path).await.map_err(sftp_error)
    }
}

/// 拒绝对根目录、相对路径或含 `..` 的路径做递归操作。
fn validate_tree_root(path: &str) -> SshResult<()> {
    validate_remote_path(path)?;
    let trimmed = path.trim_end_matches('/');
    if !path.starts_with('/') || trimmed.is_empty() || trimmed.split('/').any(|part| part == "..") {
        return Err(SshError::InvalidInput(
            "请提供有效的远端绝对路径，且不能是根目录".into(),
        ));
    }
    Ok(())
}

/// 目录项的属性：READDIR 自带 lstat 结果时直接用，服务器没给权限位时再单独 lstat。
async fn entry_attributes(
    sftp: &SftpSession,
    path: &str,
    listed: FileAttributes,
) -> SshResult<FileAttributes> {
    if listed.permissions.is_some() {
        return Ok(listed);
    }
    sftp.symlink_metadata(path)
        .await
        .map_err(|error| tree_error("读取", path, error))
}

/// 是否是真正的目录。russh-sftp 的 `is_dir()` 按位包含判断，
/// 套接字（0o140000）与块设备（0o060000）也带目录位，递归时会被误当成目录去 READDIR。
fn is_plain_dir(attrs: &FileAttributes) -> bool {
    attrs
        .permissions
        .is_some_and(|mode| mode & 0o170000 == 0o040000)
}

/// 递归操作中的失败带上具体路径，便于用户定位。
fn tree_error(action: &str, path: &str, error: russh_sftp::client::error::Error) -> SshError {
    SshError::Sftp(format!("{action} {path} 失败：{error}"))
}

/// 递归删除远端目录：后序遍历，先删文件与软链，再删已清空的目录。
///
/// 软链只删除链接本身，不跟随进入目标。遇到第一个错误立即停止，
/// 错误信息包含失败路径与已删除数量。返回删除的项目数（含目录自身）。
pub async fn delete_tree(session: &SshSession, path: &str) -> SshResult<u64> {
    validate_tree_root(path)?;
    let sftp = session.open_sftp().await?;
    let root = sftp
        .symlink_metadata(path)
        .await
        .map_err(|error| tree_error("读取", path, error))?;
    let mut deleted = 0u64;
    let mut pending = vec![(path.trim_end_matches('/').to_owned(), root, false)];
    while let Some((current, attrs, visited)) = pending.pop() {
        let result = if is_plain_dir(&attrs) {
            if visited {
                sftp.remove_dir(&current)
                    .await
                    .map_err(|error| tree_error("删除目录", &current, error))
            } else {
                let entries = sftp
                    .read_dir(&current)
                    .await
                    .map_err(|error| tree_error("读取目录", &current, error));
                match entries {
                    Ok(entries) => {
                        pending.push((current.clone(), attrs, true));
                        let mut listed = Ok(());
                        for entry in entries {
                            let child = join_path(&current, &entry.file_name());
                            match entry_attributes(&sftp, &child, entry.metadata()).await {
                                Ok(child_attrs) => pending.push((child, child_attrs, false)),
                                Err(error) => {
                                    listed = Err(error);
                                    break;
                                }
                            }
                        }
                        if listed.is_ok() {
                            continue;
                        }
                        listed
                    }
                    Err(error) => Err(error),
                }
            }
        } else {
            sftp.remove_file(&current)
                .await
                .map_err(|error| tree_error("删除", &current, error))
        };
        match result {
            Ok(()) => deleted += 1,
            Err(error) => {
                return Err(SshError::Sftp(format!("{error}（已删除 {deleted} 项）")));
            }
        }
    }
    Ok(deleted)
}

/// 修改远端路径的权限位（SFTP setstat）。
///
/// `recursive` 仅对目录生效，遍历时不跟随软链（软链本身的权限无意义）。
/// 目录当前缺少属主读/执行位时先改目录再进入，否则先处理子项再改目录，
/// 避免收紧权限后无法继续遍历。返回修改的项目数。
pub async fn chmod_path(
    session: &SshSession,
    path: &str,
    mode: u32,
    recursive: bool,
) -> SshResult<u64> {
    if mode > 0o7777 {
        return Err(SshError::InvalidInput("权限值需在 0000–7777 之间".into()));
    }
    if recursive {
        validate_tree_root(path)?;
    } else {
        validate_remote_path(path)?;
    }
    let sftp = session.open_sftp().await?;
    let set_mode = |target: String| {
        let sftp = &sftp;
        async move {
            let mut attrs = FileAttributes::empty();
            attrs.permissions = Some(mode);
            sftp.set_metadata(&target, attrs)
                .await
                .map_err(|error| tree_error("修改权限", &target, error))
        }
    };
    let root = sftp
        .symlink_metadata(path)
        .await
        .map_err(|error| tree_error("读取", path, error))?;
    if root.is_symlink() {
        return Err(SshError::InvalidInput("不能修改符号链接的权限".into()));
    }
    if !recursive || !is_plain_dir(&root) {
        set_mode(path.to_owned()).await?;
        return Ok(1);
    }
    let mut changed = 0u64;
    let mut pending = vec![(path.trim_end_matches('/').to_owned(), root, false)];
    while let Some((current, attrs, visited)) = pending.pop() {
        if attrs.is_symlink() {
            continue;
        }
        if !is_plain_dir(&attrs) || visited {
            set_mode(current).await?;
            changed += 1;
            continue;
        }
        let owner_bits = attrs.permissions.unwrap_or(0) & 0o500;
        let change_first = owner_bits != 0o500;
        if change_first {
            set_mode(current.clone()).await?;
            changed += 1;
        } else {
            pending.push((current.clone(), attrs, true));
        }
        let entries = sftp
            .read_dir(&current)
            .await
            .map_err(|error| tree_error("读取目录", &current, error))?;
        for entry in entries {
            let child = join_path(&current, &entry.file_name());
            let child_attrs = entry_attributes(&sftp, &child, entry.metadata()).await?;
            pending.push((child, child_attrs, false));
        }
    }
    Ok(changed)
}

pub async fn upload_file(
    app: &AppHandle,
    session: &SshSession,
    transfers: &TransferManager,
    request: &UploadFileRequest,
) -> SshResult<String> {
    validate_remote_path(&request.remote_path)?;
    if request.local_path.trim().is_empty() {
        return Err(SshError::InvalidInput("本地文件路径不能为空".into()));
    }

    let control = transfers.begin(&request.task_id, 0).await?;
    let result: SshResult<()> = async {
        let final_root = normalize_path(&request.remote_path);
        let mut plan =
            build_upload_plan(Path::new(&request.local_path), final_root, &control).await?;
        let total = plan.total_bytes;
        control.set_total(total);
        control.checkpoint().await?;
        let permit = control.wait_for(session.reserve_transfer_channel()).await?;
        control.checkpoint().await?;
        let mut sessions = vec![session.open_transfer_sftp(permit).await?];
        let mut staged = None;
        let result: SshResult<()> = async {
            control.checkpoint().await?;
            emit_transfer(app, TransferEvent::progress(&request.task_id, 0, total));
            if !request.overwrite && plan.entries.first().is_some_and(|entry| entry.is_directory) {
                let fingerprint = directory_transfer::plan_fingerprint(
                    &request.local_path,
                    final_root,
                    plan.entries
                        .iter()
                        .map(|entry| (entry.remote_path.as_str(), entry.is_directory, entry.bytes))
                        .collect(),
                )?;
                staged = Some(
                    directory_transfer::prepare_remote_stage(
                        &sessions[0],
                        final_root,
                        &request.task_id,
                        &fingerprint,
                        request.resume,
                    )
                    .await?,
                );
                if let Some(stage) = &staged {
                    for entry in &mut plan.entries {
                        let relative =
                            entry.remote_path.strip_prefix(final_root).ok_or_else(|| {
                                SshError::InvalidInput("目录上传计划的路径无效".into())
                            })?;
                        entry.remote_path = format!("{}{relative}", stage.content);
                    }
                }
            }
            let staged_upload = staged.is_some();
            // 先摸清整棵目录树在远端的存在情况：既是冲突检查（类型不匹配时不能
            // 覆盖前面的文件），也让后面的建目录与上传都省掉逐个探测的往返。
            let existing = find_existing_paths(
                &sessions[0],
                &plan.entries,
                request.overwrite || staged_upload,
                &control,
            )
            .await?;
            create_directories(&sessions[0], &plan.entries, &existing, &control).await?;

            let files: Vec<(UploadEntry, bool)> = plan
                .entries
                .into_iter()
                .filter(|entry| !entry.is_directory)
                .map(|entry| {
                    let exists = existing.contains(normalize_path(&entry.remote_path));
                    (entry, exists)
                })
                .collect();
            open_extra_channels(session, &mut sessions, request.concurrency, files.len()).await;

            let sessions = &sessions;
            let channel_slots: Vec<Semaphore> = sessions
                .iter()
                .map(|_| Semaphore::new(UPLOADS_PER_CHANNEL))
                .collect();
            let channel_slots = &channel_slots;
            let next_channel = AtomicUsize::new(0);
            let next_channel = &next_channel;
            let upload_control = control.as_ref();
            let concurrency = request
                .concurrency
                .min(sessions.len() * UPLOADS_PER_CHANNEL);
            run_upload_jobs(files, concurrency, |(entry, exists)| async move {
                upload_control.checkpoint().await?;
                let index = next_channel.fetch_add(1, Ordering::Relaxed) % sessions.len();
                let _slot = upload_control
                    .wait_for(async {
                        channel_slots[index]
                            .acquire()
                            .await
                            .map_err(|_| SshError::InvalidInput("上传通道已关闭".into()))
                    })
                    .await?;
                upload_control.checkpoint().await?;
                let sftp = &sessions[index];
                let file_request = UploadFileRequest {
                    local_path: entry.local_path.to_string_lossy().into_owned(),
                    remote_path: entry.remote_path.clone(),
                    ..request.clone()
                };
                upload_inner(
                    app,
                    sftp,
                    &file_request,
                    upload_control,
                    total,
                    exists,
                    staged_upload.then_some(entry.bytes),
                )
                .await
            })
            .await?;
            control.checkpoint().await?;
            if let Some(stage) = &staged {
                directory_transfer::publish_remote_stage(&sessions[0], stage).await?;
            }
            Ok(())
        }
        .await;
        for sftp in &sessions {
            let _ = sftp.close().await;
        }
        if let Some(stage) = staged {
            if directory_transfer::discard_stage(&result, request.resume) {
                let _ = delete_tree(session, &stage.directory).await;
            }
        }
        result
    }
    .await;
    transfers.finish(&request.task_id).await;
    result.map(|()| request.remote_path.clone())
}

fn is_missing(error: &russh_sftp::client::error::Error) -> bool {
    matches!(
        error,
        russh_sftp::client::error::Error::Status(status)
            if status.status_code == StatusCode::NoSuchFile
    )
}

/// 用 lstat 区分路径不存在与连接、权限错误，并保留对悬空链接的识别。
async fn stat_path(sftp: &SftpSession, path: &str) -> SshResult<Option<FileAttributes>> {
    match sftp.symlink_metadata(path).await {
        Ok(attrs) => Ok(Some(attrs)),
        Err(error) if is_missing(&error) => Ok(None),
        Err(error) => Err(sftp_error(error)),
    }
}

/// 创建仅帐户可访问的目录。权限设置失败时尝试清理刚创建的空目录。
async fn create_private_directory(sftp: &SftpSession, path: &str) -> SshResult<()> {
    sftp.create_dir(path).await.map_err(sftp_error)?;
    let mut mode = FileAttributes::empty();
    mode.permissions = Some(0o700);
    if let Err(error) = sftp.set_metadata(path, mode).await {
        let _ = sftp.remove_dir(path).await;
        return Err(sftp_error(error));
    }
    Ok(())
}

/// 去掉末尾斜杠，让“/a/b/”与“/a/b”指向同一个远端路径。
fn normalize_path(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        "/"
    } else {
        trimmed
    }
}

fn parent_path(path: &str) -> &str {
    match normalize_path(path).rsplit_once('/') {
        Some(("", _)) => "/",
        Some((parent, _)) => parent,
        None => ".",
    }
}

/// 找出计划里在远端已经存在的路径，并校验类型是否与本地一致。
///
/// 按层级逐层探测，同一层并发发起；父目录不存在的子树根本不用问。
/// 最常见的“上传一个新目录”只需要一次往返。
async fn find_existing_paths(
    sftp: &SftpSession,
    entries: &[UploadEntry],
    overwrite: bool,
    control: &TransferControl,
) -> SshResult<HashSet<String>> {
    let mut existing: HashSet<String> = HashSet::new();
    let max_depth = entries.iter().map(|entry| entry.depth).max().unwrap_or(0);
    for depth in 0..=max_depth {
        control.checkpoint().await?;
        let candidates: Vec<&UploadEntry> = entries
            .iter()
            .filter(|entry| entry.depth == depth)
            .filter(|entry| depth == 0 || existing.contains(parent_path(&entry.remote_path)))
            .collect();
        if candidates.is_empty() {
            break;
        }
        // 用显式循环收集 future，而不是闭包 map：闭包参数是引用时，tauri 命令的
        // Send 检查会把闭包推成高阶生命周期签名而编译失败。
        let mut probes = Vec::with_capacity(candidates.len());
        for entry in candidates {
            probes.push(probe_entry(sftp, entry, overwrite));
        }
        let found: Vec<Option<String>> = stream::iter(probes)
            .buffer_unordered(METADATA_CONCURRENCY)
            .try_collect()
            .await?;
        existing.extend(found.into_iter().flatten());
    }
    Ok(existing)
}

/// 探测单个计划项：返回远端已存在的规范路径，不存在则为 None。
async fn probe_entry(
    sftp: &SftpSession,
    entry: &UploadEntry,
    overwrite: bool,
) -> SshResult<Option<String>> {
    match sftp.symlink_metadata(&entry.remote_path).await {
        Ok(destination) => {
            if !overwrite {
                return Err(SshError::RemoteFileExists(entry.remote_path.clone()));
            }
            if (entry.is_directory && !destination.file_type().is_dir())
                || (!entry.is_directory && !destination.file_type().is_file())
            {
                return Err(SshError::InvalidInput(format!(
                    "远端同名路径类型不同，无法合并或覆盖：{}",
                    entry.remote_path
                )));
            }
            Ok(Some(normalize_path(&entry.remote_path).to_owned()))
        }
        Err(error) if is_missing(&error) => Ok(None),
        Err(error) => Err(sftp_error(error)),
    }
}

/// 创建远端缺失的目录：父目录一层建完再建下一层，同层并发。
async fn create_directories(
    sftp: &SftpSession,
    entries: &[UploadEntry],
    existing: &HashSet<String>,
    control: &TransferControl,
) -> SshResult<()> {
    let mut levels: BTreeMap<usize, Vec<&UploadEntry>> = BTreeMap::new();
    for entry in entries {
        if entry.is_directory && !existing.contains(normalize_path(&entry.remote_path)) {
            levels.entry(entry.depth).or_default().push(entry);
        }
    }
    for level in levels.into_values() {
        control.checkpoint().await?;
        let mut jobs = Vec::with_capacity(level.len());
        for entry in level {
            jobs.push(ensure_directory(sftp, entry));
        }
        stream::iter(jobs)
            .buffer_unordered(METADATA_CONCURRENCY)
            .try_collect::<Vec<()>>()
            .await?;
    }
    Ok(())
}

async fn ensure_directory(sftp: &SftpSession, entry: &UploadEntry) -> SshResult<()> {
    match sftp.create_dir(&entry.remote_path).await {
        Ok(()) => Ok(()),
        Err(error) => {
            // 其他并行任务可能刚建好同名目录；确认是目录就继续。
            match sftp.symlink_metadata(&entry.remote_path).await {
                Ok(destination) if destination.file_type().is_dir() => Ok(()),
                _ => Err(sftp_error(error)),
            }
        }
    }
}

/// 单个任务使用的 SFTP 通道数：按每条通道最多 3 个文件向上取整。
fn upload_channel_count(concurrency: usize, file_count: usize) -> usize {
    let by_concurrency = concurrency
        .clamp(1, MAX_UPLOAD_CHANNELS * UPLOADS_PER_CHANNEL)
        .div_ceil(UPLOADS_PER_CHANNEL);
    let by_files = file_count.div_ceil(UPLOADS_PER_CHANNEL);
    by_concurrency.min(by_files).clamp(1, MAX_UPLOAD_CHANNELS)
}

/// 补开额外的 SFTP 通道。开不出来（例如服务器 MaxSessions 已满）就用已有的继续，不算失败。
async fn open_extra_channels(
    session: &SshSession,
    sessions: &mut Vec<SftpSession>,
    concurrency: usize,
    file_count: usize,
) {
    let wanted = upload_channel_count(concurrency, file_count);
    while sessions.len() < wanted {
        match session.try_open_transfer_sftp().await {
            Ok(Some(sftp)) => sessions.push(sftp),
            Ok(None) => break,
            Err(error) => {
                log::warn!(
                    "额外 SFTP 通道打开失败，继续使用 {} 条通道上传：{error}",
                    sessions.len()
                );
                break;
            }
        }
    }
}

async fn upload_inner<R: tauri::Runtime>(
    app: &AppHandle<R>,
    sftp: &SftpSession,
    request: &UploadFileRequest,
    control: &TransferControl,
    total: u64,
    destination_exists: bool,
    staged_size: Option<u64>,
) -> SshResult<()> {
    // 续传只使用同一任务的临时文件，逐字节验证已传前缀后才从断点继续。
    let temp_path = if staged_size.is_some() {
        request.remote_path.clone()
    } else {
        remote_temp_path(&request.remote_path, &request.task_id)
    };
    let mut source = tokio::fs::File::open(&request.local_path).await?;
    let previous = stat_path(sftp, &temp_path).await?;
    if previous
        .as_ref()
        .is_some_and(|meta| !meta.file_type().is_file())
    {
        return Err(SshError::InvalidInput("续传临时路径不是普通文件".into()));
    }
    let offset = match (request.resume, previous.as_ref()) {
        (true, Some(meta)) => meta.size.ok_or_else(|| {
            SshError::InvalidInput("无法确认远端断点的文件大小，请重新创建传输任务".into())
        })?,
        _ => 0,
    };
    if offset > source.metadata().await?.len() {
        return Err(SshError::InvalidInput("源文件已变化，不能续传".into()));
    }
    let flags = if previous.is_none() {
        OpenFlags::READ | OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE
    } else if request.resume {
        OpenFlags::READ | OpenFlags::WRITE
    } else {
        OpenFlags::READ | OpenFlags::WRITE | OpenFlags::TRUNCATE
    };
    let mut target = sftp
        .open_with_flags(&temp_path, flags)
        .await
        .map_err(sftp_error)?;
    let result: SshResult<()> = async {
        if offset > 0 {
            verify_prefix(&mut source, &mut target, offset, control).await?;
            source.seek(SeekFrom::Start(offset)).await?;
            target.seek(SeekFrom::Start(offset)).await?;
            control.add_transferred(offset);
        }
        let mut buffer = vec![0_u8; upload_buffer_size(request.buffer_size_kb)];
        let mut written = offset;

        loop {
            control.checkpoint().await?;
            let read = source.read(&mut buffer).await?;
            if read == 0 {
                break;
            }
            target.write_all(&buffer[..read]).await?;
            written += read as u64;
            let transferred = control.add_transferred(read as u64);
            if control.should_report() {
                emit_transfer(
                    app,
                    TransferEvent::progress(&request.task_id, transferred, total),
                );
            }
        }
        if staged_size.is_some_and(|size| size != written) {
            return Err(SshError::InvalidInput(
                "上传期间源文件大小发生变化，请重新创建传输任务".into(),
            ));
        }

        // 不调用 flush：它会在支持 fsync 扩展的服务器上逐文件落盘，
        // 大量小文件时每个文件都多等一次磁盘同步。shutdown 会等所有写入确认后再关闭句柄。
        target.shutdown().await?;
        control.checkpoint().await?;
        if request.preserve_mtime {
            if let Some(modified) = source
                .metadata()
                .await?
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .and_then(|duration| u32::try_from(duration.as_secs()).ok())
            {
                let mut attrs = FileAttributes::empty();
                attrs.atime = Some(modified);
                attrs.mtime = Some(modified);
                sftp.set_metadata(&temp_path, attrs)
                    .await
                    .map_err(sftp_error)?;
            }
        }

        if staged_size.is_some() {
            // 私有目录中的文件已写完，由批次在最后统一发布。
        } else if destination_exists {
            replace_existing_file(sftp, request, &temp_path).await?;
        } else if let Err(error) = sftp.rename(&temp_path, &request.remote_path).await {
            // 探测之后目标才出现（其他程序刚写入）：按覆盖设置决定是替换还是报错。
            let appeared = sftp
                .try_exists(&request.remote_path)
                .await
                .map_err(sftp_error)?;
            if !appeared {
                return Err(sftp_error(error));
            }
            if !request.overwrite {
                return Err(SshError::RemoteFileExists(request.remote_path.clone()));
            }
            replace_existing_file(sftp, request, &temp_path).await?;
        }
        // 每个文件完成时都推一次进度，让小文件的进度条不被节流吞掉。
        let (transferred, _) = control.progress();
        emit_transfer(
            app,
            TransferEvent::progress(&request.task_id, transferred, total),
        );
        Ok(())
    }
    .await;

    if result.is_err() {
        let _ = target.shutdown().await;
        if !request.resume || matches!(result, Err(SshError::TransferCancelled)) {
            let _ = sftp.remove_file(&temp_path).await;
        }
    }
    result
}

/// 用已经写好的临时文件替换远端同名文件。
/// 先把旧文件挪成备份，落位失败时还能还原，避免覆盖过程中丢掉两边数据。
async fn replace_existing_file(
    sftp: &SftpSession,
    request: &UploadFileRequest,
    temp_path: &str,
) -> SshResult<()> {
    let destination = sftp
        .symlink_metadata(&request.remote_path)
        .await
        .map_err(sftp_error)?;
    if !destination.file_type().is_file() {
        return Err(SshError::InvalidInput(format!(
            "同名路径不是普通文件，不能用文件覆盖：{}",
            request.remote_path
        )));
    }

    let backup_path = remote_backup_path(&request.remote_path, &request.task_id);
    let _ = sftp.remove_file(&backup_path).await;
    sftp.rename(&request.remote_path, &backup_path)
        .await
        .map_err(sftp_error)?;
    if let Err(error) = sftp.rename(temp_path, &request.remote_path).await {
        let _ = sftp.rename(&backup_path, &request.remote_path).await;
        return Err(sftp_error(error));
    }
    let _ = sftp.remove_file(&backup_path).await;
    Ok(())
}

/// 下载远端文件。local_path 为空时写入系统临时目录，供“双击打开”使用。
pub async fn download_file(
    app: &AppHandle,
    session: &SshSession,
    transfers: &TransferManager,
    request: &DownloadFileRequest,
) -> SshResult<String> {
    validate_remote_path(&request.remote_path)?;
    let control = transfers.begin(&request.task_id, 0).await?;
    let result = async {
        control.checkpoint().await?;
        let permit = control.wait_for(session.reserve_transfer_channel()).await?;
        control.checkpoint().await?;
        let sftp = session.open_transfer_sftp(permit).await?;
        control.checkpoint().await?;
        let final_path = local_download_path(request)?;
        let result = download_to_path(app, &sftp, request, &final_path, &control).await;
        let _ = sftp.close().await;
        result.map(|()| final_path.to_string_lossy().into_owned())
    }
    .await;
    transfers.finish(&request.task_id).await;
    result
}

/// 下载新文件夹时保留同一任务的私有断点，直到整棵目录可发布。
async fn download_to_path<R: tauri::Runtime>(
    app: &AppHandle<R>,
    sftp: &SftpSession,
    request: &DownloadFileRequest,
    final_path: &Path,
    control: &TransferControl,
) -> SshResult<()> {
    let tree = plan_remote_tree(sftp, &request.remote_path, control, false).await?;
    let folder = tree
        .first()
        .is_some_and(|entry| entry.attrs.file_type().is_dir());
    validate_local_download_target(final_path, request.overwrite, folder)?;
    let staged = if folder && !request.overwrite {
        let fingerprint = directory_transfer::plan_fingerprint(
            &request.remote_path,
            &final_path.to_string_lossy(),
            tree.iter()
                .map(|entry| {
                    let directory = entry.attrs.file_type().is_dir();
                    (
                        entry.relative.as_str(),
                        directory,
                        if directory { 0 } else { entry.attrs.len() },
                    )
                })
                .collect(),
        )?;
        Some(
            directory_transfer::prepare_local_stage(
                final_path,
                &request.task_id,
                &fingerprint,
                request.resume,
            )
            .await?,
        )
    } else {
        None
    };
    let result = async {
        let allow_existing = request.overwrite || staged.is_some();
        let plan = build_download_plan(
            tree,
            staged
                .as_ref()
                .map(|stage| stage.content.as_path())
                .unwrap_or(final_path),
            allow_existing,
        )?;
        let total = plan
            .iter()
            .filter(|entry| !entry.directory)
            .map(|entry| entry.size)
            .sum();
        control.set_total(total);
        for entry in plan {
            control.checkpoint().await?;
            validate_local_download_target(&entry.local_path, allow_existing, entry.directory)?;
            if entry.directory {
                tokio::fs::create_dir_all(&entry.local_path).await?;
                continue;
            }
            if let Some(parent) = entry.local_path.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
            let temp_path = if staged.is_some() {
                entry.local_path.clone()
            } else {
                local_temp_path(&entry.local_path, &request.task_id)
            };
            let child = DownloadFileRequest {
                remote_path: entry.remote_path,
                ..request.clone()
            };
            download_inner(
                app,
                sftp,
                &child,
                DownloadTarget {
                    final_path: &entry.local_path,
                    temp_path: &temp_path,
                    total,
                    file_size: entry.size,
                },
                control,
            )
            .await?;
        }
        if let Some(stage) = &staged {
            control.checkpoint().await?;
            directory_transfer::publish_local_stage(stage, final_path).await?;
        }
        Ok(())
    }
    .await;
    if let Some(stage) = staged {
        if directory_transfer::discard_stage(&result, request.resume) {
            let _ = tokio::fs::remove_dir_all(&stage.directory).await;
        }
    }
    result
}

struct DownloadEntry {
    remote_path: String,
    local_path: PathBuf,
    size: u64,
    directory: bool,
}
struct DownloadTarget<'a> {
    final_path: &'a Path,
    temp_path: &'a Path,
    total: u64,
    file_size: u64,
}

/// 写入前拒绝路径中的链接和类型冲突，保留同名文件的显式覆盖决策。
fn validate_local_download_target(path: &Path, overwrite: bool, directory: bool) -> SshResult<()> {
    if path
        .file_name()
        .is_some_and(|name| !super::workspace_files::valid_name(&name.to_string_lossy()))
    {
        return Err(SshError::InvalidInput("本地不支持该文件名".into()));
    }
    for ancestor in path.ancestors() {
        match std::fs::symlink_metadata(ancestor) {
            Ok(meta) => {
                if local_is_link(&meta)
                    || (ancestor != path && !meta.is_dir())
                    || (ancestor == path
                        && if directory {
                            !meta.is_dir()
                        } else {
                            !meta.is_file()
                        })
                {
                    return Err(SshError::InvalidInput(format!(
                        "本地路径包含链接或类型冲突：{}",
                        ancestor.display()
                    )));
                }
                if ancestor == path && !overwrite {
                    return Err(SshError::InvalidInput(format!(
                        "本地路径已存在：{}",
                        path.display()
                    )));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// 拒绝 Windows 重解析点与 Unix 符号链接，避免暂存或文件操作跟随到其他目录。
fn local_is_link(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
    }
    #[cfg(not(windows))]
    {
        meta.is_symlink()
    }
}

struct RemoteTreeEntry {
    remote_path: String,
    relative: String,
    attrs: FileAttributes,
}

/// 先读取完整的源目录快照；同会话复制保留链接本身，下载和跨端复制沿用传输限制。
async fn plan_remote_tree(
    sftp: &SftpSession,
    source: &str,
    control: &TransferControl,
    same_session_copy: bool,
) -> SshResult<Vec<RemoteTreeEntry>> {
    let mut pending = vec![(source.to_owned(), String::new(), 0usize)];
    let mut entries = Vec::new();
    while let Some((remote, relative, depth)) = pending.pop() {
        control.checkpoint().await?;
        let meta = sftp.symlink_metadata(&remote).await.map_err(sftp_error)?;
        let kind = meta.file_type();
        if !(kind.is_dir() || kind.is_file() || (same_session_copy && kind.is_symlink())) {
            return Err(SshError::InvalidInput(format!(
                "无法传输链接或特殊文件：{remote}"
            )));
        }
        if !same_session_copy && (entries.len() >= 5000 || depth > 32) {
            return Err(SshError::InvalidInput(
                "传输目录过大：最多 5000 项、32 层".into(),
            ));
        }
        if kind.is_dir() {
            for child in sftp.read_dir(&remote).await.map_err(sftp_error)? {
                let name = child.file_name();
                if matches!(name.as_str(), "." | "..") {
                    continue;
                }
                if name.is_empty()
                    || name.contains(['/', '\0'])
                    || (!same_session_copy && name.contains('\\'))
                {
                    return Err(SshError::InvalidInput(format!("无效的远端文件名：{name}")));
                }
                if !same_session_copy && entries.len() + pending.len() + 1 >= 5000 {
                    return Err(SshError::InvalidInput("传输目录超过 5000 项".into()));
                }
                let child = if relative.is_empty() {
                    name.clone()
                } else {
                    join_path(&relative, &name)
                };
                pending.push((join_path(&remote, &name), child, depth + 1));
            }
        }
        entries.push(RemoteTreeEntry {
            remote_path: remote,
            relative,
            attrs: meta,
        });
    }
    Ok(entries)
}

/// 在写入前校验每个本地路径分量、大小写冲突与覆盖策略。
fn build_download_plan(
    tree: Vec<RemoteTreeEntry>,
    root: &Path,
    overwrite: bool,
) -> SshResult<Vec<DownloadEntry>> {
    let mut names = HashSet::new();
    tree.into_iter()
        .map(|entry| {
            let mut local = root.to_owned();
            for name in entry.relative.split('/').filter(|part| !part.is_empty()) {
                if !super::workspace_files::valid_name(name) {
                    return Err(SshError::InvalidInput(format!("本地不支持文件名：{name}")));
                }
                local.push(name);
            }
            if !names.insert(local.to_string_lossy().to_lowercase()) {
                return Err(SshError::InvalidInput(
                    "远端文件名在本地存在大小写冲突".into(),
                ));
            }
            let directory = entry.attrs.file_type().is_dir();
            validate_local_download_target(&local, overwrite, directory)?;
            Ok(DownloadEntry {
                remote_path: entry.remote_path,
                local_path: local,
                size: entry.attrs.len(),
                directory,
            })
        })
        .collect()
}

/// 按规划下载单个文件，使用累计进度，使目录下载可暂停、取消和校验续传。
async fn download_inner<R: tauri::Runtime>(
    app: &AppHandle<R>,
    sftp: &SftpSession,
    request: &DownloadFileRequest,
    target: DownloadTarget<'_>,
    control: &TransferControl,
) -> SshResult<()> {
    let DownloadTarget {
        final_path,
        temp_path,
        total,
        file_size,
    } = target;
    let base = control.progress().0;
    let previous = match tokio::fs::symlink_metadata(temp_path).await {
        Ok(meta) => Some(meta),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    if previous
        .as_ref()
        .is_some_and(|meta| !meta.is_file() || local_is_link(meta))
    {
        return Err(SshError::InvalidInput("续传临时路径不是普通文件".into()));
    }
    let offset = if request.resume {
        previous.as_ref().map(|meta| meta.len()).unwrap_or(0)
    } else {
        0
    };
    if offset > file_size {
        return Err(SshError::InvalidInput("源文件已变化，不能续传".into()));
    }
    let mut source = sftp.open(&request.remote_path).await.map_err(sftp_error)?;
    let mut target = tokio::fs::OpenOptions::new()
        .create_new(previous.is_none())
        .truncate(previous.is_some() && offset == 0)
        .read(true)
        .write(true)
        .open(temp_path)
        .await?;
    if offset > 0 {
        verify_prefix(&mut source, &mut target, offset, control).await?;
        source.seek(SeekFrom::Start(offset)).await?;
        target.seek(SeekFrom::Start(offset)).await?;
    }
    let result: SshResult<()> = async {
        let mut buffer = vec![0_u8; transfer_buffer_size(request.buffer_size_kb)];
        let mut transferred = base + offset;
        control.set_transferred(transferred);
        emit_transfer(
            app,
            TransferEvent::progress(&request.task_id, transferred, total),
        );

        loop {
            control.checkpoint().await?;
            let read = source.read(&mut buffer).await?;
            if read == 0 {
                break;
            }
            target.write_all(&buffer[..read]).await?;
            transferred += read as u64;
            control.set_transferred(transferred);
            if control.should_report() {
                emit_transfer(
                    app,
                    TransferEvent::progress(&request.task_id, transferred, total),
                );
            }
        }

        if transferred - base != file_size {
            return Err(SshError::InvalidInput(
                "下载期间源文件大小发生变化，请重试".into(),
            ));
        }
        target.flush().await?;
        target.sync_all().await?;
        control.checkpoint().await?;
        if request.preserve_mtime {
            if let Some(modified) = sftp
                .metadata(&request.remote_path)
                .await
                .map_err(sftp_error)?
                .mtime
            {
                preserve_local_mtime(temp_path, modified)?;
            }
        }

        if final_path == temp_path {
            return Ok(());
        }
        if !request.overwrite {
            super::workspace_files::local_copy::publish_copy(temp_path, final_path)?;
            return Ok(());
        }
        validate_local_download_target(final_path, true, false)?;
        if final_path.exists() {
            let backup_path = local_backup_path(final_path, &request.task_id);
            if backup_path.exists() {
                let _ = tokio::fs::remove_file(&backup_path).await;
            }
            tokio::fs::rename(final_path, &backup_path).await?;
            if let Err(error) = tokio::fs::rename(temp_path, final_path).await {
                let _ = tokio::fs::rename(&backup_path, final_path).await;
                return Err(error.into());
            }
            let _ = tokio::fs::remove_file(backup_path).await;
        } else {
            tokio::fs::rename(temp_path, final_path).await?;
        }
        Ok(())
    }
    .await;

    if result.is_err() && (!request.resume || matches!(result, Err(SshError::TransferCancelled))) {
        drop(target);
        let _ = tokio::fs::remove_file(temp_path).await;
    }
    result
}

/// 同步文件保留源端修改时间，下一次扫描不会把刚传完的相同文件再次列为差异。
fn preserve_local_mtime(path: &Path, seconds: u32) -> SshResult<()> {
    let file = std::fs::OpenOptions::new().write(true).open(path)?;
    file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(seconds as u64))?;
    Ok(())
}

/// 校验已有内容确实来自当前源文件，源已变化时保留断点并拒绝混合写入。
async fn verify_prefix<A: AsyncRead + Unpin, B: AsyncRead + Unpin>(
    source: &mut A,
    target: &mut B,
    mut remaining: u64,
    control: &TransferControl,
) -> SshResult<()> {
    let mut left = vec![0u8; 65536];
    let mut right = vec![0u8; 65536];
    while remaining > 0 {
        control.checkpoint().await?;
        let count = remaining.min(left.len() as u64) as usize;
        source.read_exact(&mut left[..count]).await?;
        target.read_exact(&mut right[..count]).await?;
        if left[..count] != right[..count] {
            return Err(SshError::InvalidInput(
                "源文件内容已变化，不能续传；请重新创建传输任务".into(),
            ));
        }
        remaining -= count as u64;
    }
    Ok(())
}

fn validate_remote_path(path: &str) -> SshResult<()> {
    if path.trim().is_empty() {
        return Err(SshError::InvalidInput("远端路径不能为空".into()));
    }
    Ok(())
}

fn sftp_error(error: russh_sftp::client::error::Error) -> SshError {
    SshError::Sftp(error.to_string())
}

fn safe_task_id(task_id: &str) -> String {
    task_id
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || *character == '-' || *character == '_'
        })
        .take(80)
        .collect()
}

fn remote_temp_path(remote_path: &str, task_id: &str) -> String {
    let (parent, name) = remote_path.rsplit_once('/').unwrap_or((".", remote_path));
    let parent = if parent.is_empty() { "/" } else { parent };
    join_path(
        parent,
        &format!(".{name}.miraihub-{}.part", safe_task_id(task_id)),
    )
}

fn remote_backup_path(remote_path: &str, task_id: &str) -> String {
    let (parent, name) = remote_path.rsplit_once('/').unwrap_or((".", remote_path));
    let parent = if parent.is_empty() { "/" } else { parent };
    join_path(
        parent,
        &format!(".{name}.miraihub-{}.backup", safe_task_id(task_id)),
    )
}

fn local_temp_path(final_path: &Path, task_id: &str) -> PathBuf {
    PathBuf::from(format!(
        "{}.miraihub-{}.part",
        final_path.to_string_lossy(),
        safe_task_id(task_id)
    ))
}

fn local_backup_path(final_path: &Path, task_id: &str) -> PathBuf {
    PathBuf::from(format!(
        "{}.miraihub-{}.backup",
        final_path.to_string_lossy(),
        safe_task_id(task_id)
    ))
}

/// 选择父目录时只附加合法的单个文件名，其他入口沿用另存为和临时打开语义。
fn local_download_path(request: &DownloadFileRequest) -> SshResult<PathBuf> {
    let DownloadFileRequest {
        local_path,
        remote_path,
        task_id,
        ..
    } = request;
    if request.into_directory {
        let name = remote_path.rsplit('/').next().unwrap_or_default();
        if local_path.is_empty() || !super::workspace_files::valid_name(name) {
            return Err(SshError::InvalidInput(format!("本地不支持文件名：{name}")));
        }
        return Ok(Path::new(local_path).join(name));
    }
    if !local_path.trim().is_empty() {
        return Ok(PathBuf::from(local_path));
    }

    let remote_name = remote_path.rsplit('/').next().unwrap_or("remote-file");
    let safe_name: String = remote_name
        .chars()
        .map(|character| {
            if matches!(
                character,
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
            ) {
                '_'
            } else {
                character
            }
        })
        .collect();
    Ok(std::env::temp_dir()
        .join("MiraiHub")
        .join(format!("{}-{safe_name}", safe_task_id(task_id))))
}

/// 解析 `pwd` + `ls -lA` 的合并输出，保留规范目录名末尾的合法空格，避免后续导航指向另一个目录。
fn parse_listing(stdout: &str) -> DirectoryListing {
    let mut lines = stdout.lines();

    // lines 已移除换行符；目录名本身的空格不能当作格式空白裁剪。
    let path = lines.next().unwrap_or("/").to_owned();

    let entries = lines
        .filter(|line| !line.trim().is_empty())
        // ls 的首行 "total 123" 不是文件项
        .filter(|line| !line.starts_with("total "))
        .filter_map(|line| parse_entry(line, &path))
        .collect();

    DirectoryListing { path, entries }
}

/// 解析一行 `ls -lA --time-style=full-iso` 输出。
///
/// 格式：`-rw-r--r-- 1 user group 1234 2024-05-22 09:41:21.000000000 +0800 name`
/// 文件名可能含空格，所以逐个取走前面的定长字段，剩下的整体作为名字 ——
/// 简单 split_whitespace 取最后一段会把 "my notes.txt" 截成 "notes.txt"。
fn parse_entry(line: &str, dir: &str) -> Option<RemoteFile> {
    // perms links owner group size date time
    let (mut head, mut rest) = take_fields(line, 7)?;

    // 字符 / 块设备的大小列是 "主设备号, 次设备号" 两段，多吃一列才能对齐后面的日期
    let device = head[4].ends_with(',');
    if device {
        let (extra, tail) = next_field(rest)?;
        head.remove(4);
        head.push(extra);
        rest = tail;
    }

    let permissions = head[0];
    let owner = head[2];
    let group = head[3];
    let size: u64 = if device {
        0
    } else {
        head[4].parse().unwrap_or(0)
    };

    // 第 8 个字段两种格式都有，但含义不同：
    // full-iso 里是时区（+0800），短格式里是时间（09:41）或年份（2023）。
    // 无论哪种，文件名都从它之后开始
    let (eighth, name_part) = next_name_field(rest)?;

    // full-iso 不被内核自带的 ls 支持时会退化成短格式，
    // 短格式没有年份信息，索性不猜时间，让前端显示为未知
    let modified_at = if is_timezone(eighth) {
        parse_iso_datetime(head[5], head[6], eighth)
    } else {
        0
    };

    // 符号链接的 " -> 目标" 要从名字里摘出来；普通文件名本身可能含 " -> "，不能拆
    let kind = kind_of(permissions);
    let name_part = name_part.trim_end_matches('\r');
    let (name, link_target) = match name_part.split_once(" -> ") {
        Some((name, target)) if kind == FileKind::Symlink => (name, Some(target.to_owned())),
        _ => (name_part, None),
    };

    // 不再 trim：文件名首尾的空格是名字的一部分，去掉后路径会指向别的文件
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }

    Some(RemoteFile {
        path: join_path(dir, name),
        name: name.to_owned(),
        kind,
        size,
        modified_at,
        permissions: permissions.to_owned(),
        owner: owner.to_owned(),
        group: group.to_owned(),
        link_target,
    })
}

/// 取走开头的 `count` 个空白分隔字段，返回它们与剩余部分。
///
/// 不用 `splitn`：ls 为对齐会插入连续空格，
/// splitn 把中间的空字符串也算进分割次数，字段就错位了。
fn take_fields(line: &str, count: usize) -> Option<(Vec<&str>, &str)> {
    let mut fields = Vec::with_capacity(count);
    let mut rest = line;

    for _ in 0..count {
        let (field, tail) = next_field(rest)?;
        fields.push(field);
        rest = tail;
    }

    Some((fields, rest))
}

/// 取下一个字段与其后的剩余部分（已跳过前导空白）。
fn next_field(input: &str) -> Option<(&str, &str)> {
    let trimmed = input.trim_start();
    if trimmed.is_empty() {
        return None;
    }

    let end = trimmed.find(char::is_whitespace).unwrap_or(trimmed.len());

    Some((&trimmed[..end], trimmed[end..].trim_start()))
}

/// 取文件名前的最后一个字段：与 `next_field` 不同，字段后只跳过一个分隔空格，
/// 保留文件名开头的空格。
fn next_name_field(input: &str) -> Option<(&str, &str)> {
    let trimmed = input.trim_start();
    if trimmed.is_empty() {
        return None;
    }
    let end = trimmed.find(char::is_whitespace)?;
    let rest = &trimmed[end..];
    Some((&trimmed[..end], rest.strip_prefix(' ').unwrap_or(rest)))
}

/// 是否是 `+0800` / `-0500` 这样的时区偏移。
fn is_timezone(field: &str) -> bool {
    field.len() == 5
        && matches!(field.as_bytes()[0], b'+' | b'-')
        && field[1..].bytes().all(|b| b.is_ascii_digit())
}

/// 权限串首字符决定类型。
fn kind_of(permissions: &str) -> FileKind {
    match permissions.chars().next() {
        Some('d') => FileKind::Directory,
        Some('l') => FileKind::Symlink,
        Some('-') => FileKind::File,
        _ => FileKind::Other,
    }
}

/// 拼接目录与文件名。根目录不重复斜杠。
fn join_path(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// 解析 `2024-05-22` + `09:41:21.000000000` + `+0800` 为 Unix 毫秒（UTC）。
///
/// 自己算而不是引入 chrono：只需要这一处日期解析，
/// 格式还是固定的 ISO，为它多一个依赖不划算。
fn parse_iso_datetime(date: &str, time: &str, timezone: &str) -> i64 {
    let mut date_parts = date.split('-');
    let year: i64 = date_parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let month: i64 = date_parts.next().and_then(|v| v.parse().ok()).unwrap_or(1);
    let day: i64 = date_parts.next().and_then(|v| v.parse().ok()).unwrap_or(1);

    if year == 0 {
        return 0;
    }

    // 小数秒直接丢掉，毫秒精度对文件列表没有意义
    let time = time.split('.').next().unwrap_or(time);
    let mut time_parts = time.split(':');
    let hour: i64 = time_parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let minute: i64 = time_parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let second: i64 = time_parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);

    let days = days_from_civil(year, month, day);

    let local_seconds = days * 86400 + hour * 3600 + minute * 60 + second;

    // `+0800` 表示本地时间比 UTC 快 8 小时，因此换算成 UTC 要减去偏移。
    // 字段在调用前已由 is_timezone 校验，这里仍用安全解析，异常时按 UTC 兜底。
    let offset_sign = if timezone.starts_with('-') { -1 } else { 1 };
    let offset_hours = timezone
        .get(1..3)
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    let offset_minutes = timezone
        .get(3..5)
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    let offset_seconds = offset_sign * (offset_hours * 3600 + offset_minutes * 60);

    (local_seconds - offset_seconds) * 1000
}

/// 公历日期 → 距 1970-01-01 的天数。
///
/// Howard Hinnant 的 days_from_civil 算法：把 3 月当作年首，
/// 闰日就落在年尾，闰年判断不必再分情况讨论。
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;

    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;

    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creation_stays_inside_the_selected_directory() {
        assert_eq!(create_child_path("/", "new.txt").unwrap(), "/new.txt");
        assert_eq!(
            create_child_path("/etc/nginx/", "sites").unwrap(),
            "/etc/nginx/sites"
        );
        for name in [
            "",
            ".",
            "..",
            "../other",
            "a/b",
            "a\\b",
            "a\0b",
            "line\nbreak",
        ] {
            assert!(create_child_path("/etc", name).is_err());
        }
        assert!(create_child_path("relative", "new.txt").is_err());
    }

    #[test]
    fn parses_full_iso_entry() {
        let line =
            "-rw-r--r-- 1 ubuntu ubuntu 2048 2024-05-22 09:41:21.000000000 +0800 package.json";
        let entry = parse_entry(line, "/home/ubuntu").unwrap();

        assert_eq!(entry.name, "package.json");
        assert_eq!(entry.path, "/home/ubuntu/package.json");
        assert_eq!(entry.kind, FileKind::File);
        assert_eq!(entry.size, 2048);
        assert_eq!(entry.owner, "ubuntu");
        assert!(entry.modified_at > 0);
    }

    #[test]
    fn parses_directory() {
        let line = "drwxr-xr-x 4 root root 4096 2024-05-20 18:30:00.000000000 +0000 logs";
        let entry = parse_entry(line, "/var").unwrap();

        assert_eq!(entry.kind, FileKind::Directory);
        assert_eq!(entry.path, "/var/logs");
    }

    #[test]
    fn extracts_symlink_target() {
        let line = "lrwxrwxrwx 1 root root 7 2024-05-20 18:30:00.000000000 +0000 sh -> dash";
        let entry = parse_entry(line, "/bin").unwrap();

        assert_eq!(entry.kind, FileKind::Symlink);
        assert_eq!(entry.name, "sh");
        assert_eq!(entry.link_target.as_deref(), Some("dash"));
    }

    /// 文件名里的空格不能把字段切错位
    #[test]
    fn keeps_spaces_in_filename() {
        let line = "-rw-r--r-- 1 u g 10 2024-05-22 09:41:21.000000000 +0800 my notes.txt";
        let entry = parse_entry(line, "/tmp").unwrap();

        assert_eq!(entry.name, "my notes.txt");
        assert_eq!(entry.path, "/tmp/my notes.txt");
    }

    /// 老版 ls 不认 --time-style，退化成短格式时至少要把名字取对
    #[test]
    fn handles_short_date_format() {
        let line = "-rw-r--r-- 1 u g 10 May 22 09:41 readme.md";
        let entry = parse_entry(line, "/tmp").unwrap();

        assert_eq!(entry.name, "readme.md");
        assert_eq!(entry.modified_at, 0);
    }

    #[test]
    fn skips_total_line_and_dot_entries() {
        let stdout = "/home/ubuntu\ntotal 24\n\
                      drwxr-xr-x 2 u g 4096 2024-05-22 09:41:21.000000000 +0800 .\n\
                      -rw-r--r-- 1 u g 10 2024-05-22 09:41:21.000000000 +0800 a.txt\n";
        let listing = parse_listing(stdout);

        assert_eq!(listing.path, "/home/ubuntu");
        assert_eq!(listing.entries.len(), 1);
        assert_eq!(listing.entries[0].name, "a.txt");
    }

    /// pwd 路径末尾的空格属于目录名称，后续子路径也必须保留它。
    #[test]
    fn keeps_edge_spaces_in_directory_path() {
        let listing = parse_listing(
            "/tmp/ edge dir \r\n-rw-r--r-- 1 u g 10 2024-05-22 09:41:21.000000000 +0800 a.txt\r\n",
        );
        assert_eq!(listing.path, "/tmp/ edge dir ");
        assert_eq!(listing.entries[0].path, "/tmp/ edge dir /a.txt");
    }

    #[test]
    fn keeps_arrow_and_edge_spaces_in_regular_file_names() {
        let line = "-rw-r--r-- 1 u g 10 2024-05-22 09:41:21.000000000 +0800  a -> b ";
        let entry = parse_entry(line, "/tmp").unwrap();

        assert_eq!(entry.name, " a -> b ");
        assert_eq!(entry.link_target, None);
    }

    #[test]
    fn symlink_with_spaces_on_both_sides() {
        let line = "lrwxrwxrwx 1 u g 9 2024-05-22 09:41:21.000000000 +0800 my link -> my target";
        let entry = parse_entry(line, "/tmp").unwrap();

        assert_eq!(entry.name, "my link");
        assert_eq!(entry.link_target.as_deref(), Some("my target"));
    }

    #[test]
    fn parses_device_entries_with_major_minor() {
        let line = "crw-rw---- 1 root tty 4,   1 2024-05-20 18:30:00.000000000 +0000 tty1";
        let entry = parse_entry(line, "/dev").unwrap();

        assert_eq!(entry.name, "tty1");
        assert_eq!(entry.kind, FileKind::Other);
        assert_eq!(entry.size, 0);
        assert!(entry.modified_at > 0);
    }

    #[test]
    fn recursive_operations_refuse_root() {
        assert!(validate_tree_root("/").is_err());
        assert!(validate_tree_root("//").is_err());
        assert!(validate_tree_root("relative").is_err());
        assert!(validate_tree_root("/var/../").is_err());
        assert!(validate_tree_root("/var/www").is_ok());
    }

    #[test]
    fn sockets_and_block_devices_are_not_directories() {
        let attrs = |mode: u32| {
            let mut attrs = FileAttributes::empty();
            attrs.permissions = Some(mode);
            attrs
        };
        assert!(is_plain_dir(&attrs(0o040755)));
        assert!(!is_plain_dir(&attrs(0o140755)));
        assert!(!is_plain_dir(&attrs(0o060660)));
        assert!(!is_plain_dir(&attrs(0o120777)));
        assert!(!is_plain_dir(&FileAttributes::empty()));
    }

    #[test]
    fn joins_root_without_double_slash() {
        assert_eq!(join_path("/", "etc"), "/etc");
        assert_eq!(join_path("/home", "user"), "/home/user");
    }

    #[test]
    fn converts_epoch_correctly() {
        // 1970-01-01 00:00:00 是 0
        assert_eq!(parse_iso_datetime("1970-01-01", "00:00:00", "+0000"), 0);
        // 1970-01-02 00:00:00 是 86400 秒
        assert_eq!(
            parse_iso_datetime("1970-01-02", "00:00:00", "+0000"),
            86_400_000
        );
        // 2024-05-22 09:41:21 +0800 = 2024-05-22 01:41:21 UTC
        assert_eq!(
            parse_iso_datetime("2024-05-22", "09:41:21.000000000", "+0800"),
            1_716_342_081_000
        );
    }

    #[test]
    fn builds_hidden_remote_part_path_next_to_destination() {
        assert_eq!(
            remote_temp_path("/var/www/app.js", "transfer-1"),
            "/var/www/.app.js.miraihub-transfer-1.part"
        );
        assert_eq!(
            remote_temp_path("/app.js", "transfer-1"),
            "/.app.js.miraihub-transfer-1.part"
        );
    }

    #[test]
    fn task_id_cannot_escape_temporary_path() {
        assert_eq!(safe_task_id("../../bad:id"), "badid");
    }

    #[test]
    fn parent_path_handles_root_and_trailing_slash() {
        assert_eq!(parent_path("/var/www/app.js"), "/var/www");
        assert_eq!(parent_path("/var/www/"), "/var");
        assert_eq!(parent_path("/etc"), "/");
        assert_eq!(normalize_path("/uploads/"), "/uploads");
        assert_eq!(normalize_path("/"), "/");
    }

    #[test]
    fn channel_count_scales_with_files_and_concurrency() {
        assert_eq!(upload_channel_count(12, 1), 1);
        assert_eq!(upload_channel_count(12, 4), 2);
        assert_eq!(upload_channel_count(12, 100), 4);
        assert_eq!(upload_channel_count(1, 100), 1);
        assert_eq!(upload_channel_count(4, 100), 2);
        assert_eq!(upload_channel_count(8, 100), 3);
        assert_eq!(upload_channel_count(32, 1000), 4);
    }

    #[test]
    fn copied_directory_cannot_target_itself_or_descendants() {
        assert!(validate_copy_destination("/data/app", "/data/app").is_err());
        assert!(validate_copy_destination("/data/app", "/data/app/backups/app").is_err());
        assert!(validate_copy_destination("/", "/backup").is_err());
        assert!(validate_copy_destination("/data/app", "/data/application/app").is_ok());
        assert!(validate_copy_destination("/data/app", "/backup/app").is_ok());
    }
}

#[cfg(test)]
mod resume_tests {
    use super::*;
    /// macOS 的系统临时目录经过 /var 符号链接；先定位真实测试根目录，再验证文件覆盖与类型防护。
    #[test]
    fn downloads_require_explicit_overwrite_and_matching_local_types() {
        let root =
            std::env::temp_dir().join(format!("miraihub-download-{}", rand::random::<u64>()));
        std::fs::create_dir(&root).unwrap();
        let root = std::fs::canonicalize(root).unwrap();
        let file = root.join("existing.txt");
        std::fs::write(&file, b"keep").unwrap();
        assert!(validate_local_download_target(&file, false, false).is_err());
        assert!(validate_local_download_target(&file, true, false).is_ok());
        assert!(validate_local_download_target(&file, true, true).is_err());
        assert!(validate_local_download_target(&file.join("child.txt"), true, false).is_err());
        assert!(validate_local_download_target(&root.join("CON"), false, false).is_err());
        assert!(validate_local_download_target(&root.join("new.txt"), false, false).is_ok());
        assert_eq!(std::fs::read(&file).unwrap(), b"keep");
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
    /// 使用真实临时根目录后，下载仍必须拒绝用户目录内的文件链接和目录链接。
    #[cfg(unix)]
    #[test]
    fn downloads_still_reject_file_and_directory_symlinks() {
        use std::os::unix::fs::symlink;
        let root =
            std::env::temp_dir().join(format!("miraihub-download-links-{}", rand::random::<u64>()));
        std::fs::create_dir(&root).unwrap();
        let root = std::fs::canonicalize(root).unwrap();
        let directory = root.join("actual");
        std::fs::create_dir(&directory).unwrap();
        let target = directory.join("existing.txt");
        std::fs::write(&target, b"keep").unwrap();
        let directory_link = root.join("linked-directory");
        let file_link = root.join("linked-file.txt");
        symlink(&directory, &directory_link).unwrap();
        symlink(&target, &file_link).unwrap();
        assert!(validate_local_download_target(&target, true, false).is_ok());
        assert!(validate_local_download_target(&file_link, true, false).is_err());
        assert!(
            validate_local_download_target(&directory_link.join("new.txt"), false, false).is_err()
        );
        assert!(validate_local_download_target(&directory_link, true, true).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"keep");
        std::fs::remove_file(file_link).unwrap();
        std::fs::remove_file(directory_link).unwrap();
        std::fs::remove_file(target).unwrap();
        std::fs::remove_dir(directory).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    fn directory_sync_preserves_modified_time_for_repeat_scans() {
        let path =
            std::env::temp_dir().join(format!("miraihub-sync-time-{}.tmp", rand::random::<u64>()));
        std::fs::write(&path, b"sync").unwrap();
        preserve_local_mtime(&path, 1_700_000_000).unwrap();
        let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::fs::remove_file(path).unwrap();
        assert_eq!(
            modified
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs(),
            1_700_000_000
        );
    }
    #[tokio::test]
    async fn resume_verifies_every_byte_and_honors_cancellation() {
        let manager = TransferManager::default();
        let control = manager.begin("prefix", 7).await.unwrap();
        let mut source = std::io::Cursor::new(b"abcdefg".to_vec());
        let mut partial = std::io::Cursor::new(b"abc".to_vec());
        verify_prefix(&mut source, &mut partial, 3, &control)
            .await
            .unwrap();
        assert_eq!(source.position(), 3);
        let mut changed = std::io::Cursor::new(b"abX".to_vec());
        source.set_position(0);
        assert!(verify_prefix(&mut source, &mut changed, 3, &control)
            .await
            .is_err());
        manager.cancel("prefix").await.unwrap();
        source.set_position(0);
        partial.set_position(0);
        assert!(matches!(
            verify_prefix(&mut source, &mut partial, 3, &control).await,
            Err(SshError::TransferCancelled)
        ));
    }
}

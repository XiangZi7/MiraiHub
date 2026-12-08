//! 目录同步扫描、过滤、校验和目标目录准备。

use super::{valid_name, FileEntry};
use crate::error::{AppError, AppResult};
use crate::ssh::{tunnels, SessionManager};
use russh_sftp::client::{error::Error as SftpError, SftpSession};
use russh_sftp::protocol::StatusCode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, Metadata};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};
use tauri::{State, WebviewWindow};
use tokio::io::{AsyncRead, AsyncReadExt};

const MAX_ENTRIES: usize = 5000;
const MAX_DEPTH: usize = 32;
const MAX_HASH_FILE: u64 = 16 * 1024 * 1024;
const MAX_HASH_TOTAL: u64 = 128 * 1024 * 1024;
const MAX_HASH_FILES: usize = 128;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SyncOptions {
    include: Vec<String>,
    exclude: Vec<String>,
    checksum: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncScan {
    local_root: String,
    remote_root: String,
    local: Vec<FileEntry>,
    remote: Vec<FileEntry>,
    checksum_skipped: usize,
    local_case_insensitive: bool,
}

#[derive(Clone)]
struct Filters {
    include: Vec<Vec<String>>,
    exclude: Vec<Vec<String>>,
}

impl Filters {
    /// 按根目录相对路径解析模式，防止粘贴了绝对路径或超大模式表。
    fn new(options: &SyncOptions) -> AppResult<Self> {
        fn parse(patterns: &[String]) -> AppResult<Vec<Vec<String>>> {
            if patterns.len() > 32 {
                return Err(AppError::invalid_input("包含和排除规则各最多 32 条"));
            }
            patterns
                .iter()
                .map(|pattern| {
                    let parts: Vec<String> = pattern.split('/').map(str::to_owned).collect();
                    if pattern.len() > 512
                        || parts.len() > MAX_DEPTH
                        || pattern.contains(['\\', ':'])
                        || pattern.chars().any(char::is_control)
                        || parts
                            .iter()
                            .any(|part| part.is_empty() || matches!(part.as_str(), "." | ".."))
                    {
                        return Err(AppError::invalid_input(format!(
                            "同步规则须为有效的相对路径：{pattern}"
                        )));
                    }
                    Ok(parts)
                })
                .collect()
        }
        Ok(Self {
            include: parse(&options.include)?,
            exclude: parse(&options.exclude)?,
        })
    }

    /// 排除规则匹配目录时跳过整个子树。
    fn excludes(&self, path: &str) -> bool {
        self.exclude
            .iter()
            .any(|pattern| matches_path(pattern, path))
    }

    /// 未匹配包含规则的项目仍提供元数据，用于检测目标端的父目录冲突。
    fn includes(&self, path: &str) -> bool {
        self.include.is_empty()
            || self
                .include
                .iter()
                .any(|pattern| matches_path(pattern, path))
    }
}

/// 按路径组件匹配，独立的 `**` 可跨零个或多个目录层。
fn matches_path(pattern: &[String], path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    let mut reachable = vec![false; parts.len() + 1];
    reachable[0] = true;
    for fragment in pattern {
        if fragment == "**" {
            for index in 1..reachable.len() {
                reachable[index] |= reachable[index - 1];
            }
        } else {
            for index in (0..parts.len()).rev() {
                reachable[index + 1] =
                    reachable[index] && matches_component(fragment, parts[index]);
            }
            reachable[0] = false;
        }
    }
    reachable[parts.len()]
}

/// 单组件支持 `?` 匹配字符、`*` 匹配任意长度，不使用正则表达式。
fn matches_component(pattern: &str, name: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let name: Vec<char> = name.chars().collect();
    let (mut at, mut in_pattern, mut matched) = (0, 0, 0);
    let mut star = None;
    while at < name.len() {
        match pattern.get(in_pattern).copied() {
            Some('*') => {
                star = Some(in_pattern);
                matched = at;
                in_pattern += 1;
            }
            Some(ch) if ch == '?' || ch == name[at] => {
                at += 1;
                in_pattern += 1;
            }
            _ => {
                let Some(star) = star else { return false };
                matched += 1;
                at = matched;
                in_pattern = star + 1;
            }
        }
    }
    pattern[in_pattern..].iter().all(|ch| *ch == '*')
}

/// 同步不跟随本地符号链接或 Windows 目录联接。
fn local_link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

fn local_mtime(meta: &Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |time| time.as_millis() as i64)
}

fn relative_child(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}/{name}")
    }
}

fn remote_child(root: &str, path: &str) -> String {
    format!("{}/{}", root.trim_end_matches('/'), path)
}

fn check_scan_limit(count: usize, depth: usize) -> AppResult<()> {
    if count >= MAX_ENTRIES || depth >= MAX_DEPTH {
        Err(AppError::invalid_input("同步目录过大：最多 5000 项、32 层"))
    } else {
        Ok(())
    }
}

/// 扫描选定的本地目录，保留安全的父级元数据，同时在排除项处停止遍历。
fn local_tree(root: &Path, filters: &Filters) -> AppResult<Vec<FileEntry>> {
    let mut entries = Vec::new();
    let mut pending = vec![(root.to_path_buf(), String::new(), 0usize)];
    while let Some((path, relative, depth)) = pending.pop() {
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| AppError::invalid_input("同步目录包含链接或不兼容的文件名"))?;
            let path = relative_child(&relative, &name);
            if filters.excludes(&path) {
                continue;
            }
            let meta = fs::symlink_metadata(entry.path())?;
            if !valid_name(&name) || local_link(&meta) {
                return Err(AppError::invalid_input("同步目录包含链接或不兼容的文件名"));
            }
            if !meta.is_dir() && !meta.is_file() {
                continue;
            }
            check_scan_limit(entries.len(), depth)?;
            if meta.is_dir() {
                pending.push((entry.path(), path.clone(), depth + 1));
            }
            entries.push(FileEntry {
                included: Some(filters.includes(&path)),
                sha256: None,
                path,
                name,
                directory: meta.is_dir(),
                size: meta.len(),
                modified_at: local_mtime(&meta),
            });
        }
    }
    Ok(entries)
}

/// 扫描选定远端树，过滤规则与本地侧一致，且不跟随符号链接。
async fn remote_tree(
    sftp: &SftpSession,
    root: &str,
    filters: &Filters,
) -> AppResult<Vec<FileEntry>> {
    let mut entries = Vec::new();
    let mut pending = vec![(String::new(), 0usize)];
    while let Some((relative, depth)) = pending.pop() {
        for entry in sftp
            .read_dir(remote_child(root, &relative))
            .await
            .map_err(sftp_error)?
        {
            let name = entry.file_name();
            if matches!(name.as_str(), "." | "..") {
                continue;
            }
            let path = relative_child(&relative, &name);
            if filters.excludes(&path) {
                continue;
            }
            let meta = entry.metadata();
            if !valid_name(&name) || meta.is_symlink() {
                return Err(AppError::invalid_input("同步目录包含链接或不兼容的文件名"));
            }
            if !meta.is_dir() && !meta.is_regular() {
                continue;
            }
            check_scan_limit(entries.len(), depth)?;
            if meta.is_dir() {
                pending.push((path.clone(), depth + 1));
            }
            entries.push(FileEntry {
                included: Some(filters.includes(&path)),
                sha256: None,
                path,
                name,
                directory: meta.is_dir(),
                size: meta.size.unwrap_or(0),
                modified_at: meta.mtime.unwrap_or(0) as i64 * 1000,
            });
        }
    }
    Ok(entries)
}

fn sftp_error(error: SftpError) -> AppError {
    AppError::internal(error.to_string())
}

fn changed_file() -> AppError {
    AppError::invalid_input("文件在校验时发生变化，请重新预览")
}

/// 流式计算快照大小以内的内容摘要，尺寸在读取期间改变则要求重新扫描。
async fn hash_file<R: AsyncRead + Unpin>(mut input: R, size: u64) -> AppResult<String> {
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    let mut remaining = size;
    while remaining != 0 {
        let limit = remaining.min(buffer.len() as u64) as usize;
        let read = input.read(&mut buffer[..limit]).await?;
        if read == 0 {
            return Err(changed_file());
        }
        remaining -= read as u64;
        hasher.update(&buffer[..read]);
    }
    if input.read(&mut buffer[..1]).await? != 0 {
        return Err(changed_file());
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// 只校验双方同名、同大小的候选文件，限制单文件和整个扫描的读取量。
async fn hash_candidates(
    local_root: &Path,
    remote_root: &str,
    local: &mut [FileEntry],
    remote: &mut [FileEntry],
    sftp: &SftpSession,
) -> AppResult<usize> {
    let remote_files: HashMap<&str, usize> = remote
        .iter()
        .enumerate()
        .filter(|(_, file)| !file.directory && file.included == Some(true))
        .map(|(index, file)| (file.path.as_str(), index))
        .collect();
    let mut pairs: Vec<(usize, usize)> = local
        .iter()
        .enumerate()
        .filter(|(_, file)| !file.directory && file.included == Some(true))
        .filter_map(|(index, file)| {
            remote_files
                .get(file.path.as_str())
                .map(|remote_index| (index, *remote_index))
        })
        .filter(|(local_index, remote_index)| {
            local[*local_index].size == remote[*remote_index].size
        })
        .collect();
    pairs.sort_by(|(a, _), (b, _)| local[*a].path.cmp(&local[*b].path));
    let mut bytes = 0u64;
    let mut skipped = 0;
    let mut hashed = 0;
    for (local_index, remote_index) in pairs {
        let left = &mut local[local_index];
        let right = &mut remote[remote_index];
        if hashed >= MAX_HASH_FILES
            || left.size > MAX_HASH_FILE
            || bytes + left.size * 2 > MAX_HASH_TOTAL
        {
            skipped += 1;
            continue;
        }
        let local_path = local_root.join(&left.path);
        let remote_path = remote_child(remote_root, &right.path);
        let local_meta = tokio::fs::symlink_metadata(&local_path).await?;
        let remote_meta = sftp
            .symlink_metadata(&remote_path)
            .await
            .map_err(sftp_error)?;
        if local_link(&local_meta)
            || !local_meta.is_file()
            || local_meta.len() != left.size
            || local_mtime(&local_meta) != left.modified_at
            || !tokio::fs::canonicalize(&local_path)
                .await?
                .starts_with(local_root)
            || !remote_meta.is_regular()
            || remote_meta.size.unwrap_or(0) != right.size
            || remote_meta.mtime.unwrap_or(0) as i64 * 1000 != right.modified_at
            || sftp.canonicalize(&remote_path).await.map_err(sftp_error)? != remote_path
        {
            return Err(changed_file());
        }
        let local_file = tokio::fs::File::open(&local_path).await?;
        let remote_file = sftp.open(&remote_path).await.map_err(sftp_error)?;
        let (a, b) = tokio::try_join!(
            hash_file(local_file, left.size),
            hash_file(remote_file, right.size)
        )?;
        left.sha256 = Some(a);
        right.sha256 = Some(b);
        bytes += left.size * 2;
        hashed += 1;
    }
    Ok(skipped)
}

/// 获取两端目录快照，可按路径过滤并对同大小候选文件进行有限的 SHA-256 校验。
#[tauri::command]
pub async fn ssh_sync_scan(
    window: WebviewWindow,
    manager: State<'_, SessionManager>,
    session_id: String,
    local_path: String,
    remote_path: String,
    options: Option<SyncOptions>,
) -> AppResult<SyncScan> {
    tunnels::main_window(&window)?;
    let options = options.unwrap_or_default();
    let filters = Filters::new(&options)?;
    let local_filters = filters.clone();
    let (local_root, mut local) = tokio::task::spawn_blocking(move || {
        let root = fs::canonicalize(local_path)?;
        let entries = local_tree(&root, &local_filters)?;
        Ok::<_, AppError>((root, entries))
    })
    .await
    .map_err(|_| AppError::internal("扫描本地目录失败"))??;
    let session = manager.get(&session_id).await?;
    let sftp = session.open_sftp().await?;
    let timeout = if options.checksum {
        Duration::from_secs(120)
    } else {
        Duration::from_secs(45)
    };
    let result = tokio::time::timeout(timeout, async {
        let remote_root = sftp.canonicalize(&remote_path).await.map_err(sftp_error)?;
        let mut remote = remote_tree(&sftp, &remote_root, &filters).await?;
        let checksum_skipped = if options.checksum {
            hash_candidates(&local_root, &remote_root, &mut local, &mut remote, &sftp).await?
        } else {
            0
        };
        Ok(SyncScan {
            local_root: local_root.to_string_lossy().into_owned(),
            remote_root,
            local,
            remote,
            checksum_skipped,
            local_case_insensitive: cfg!(any(windows, target_os = "macos")),
        })
    })
    .await
    .unwrap_or_else(|_| Err(AppError::internal("扫描远端目录超时")));
    let _ = sftp.close().await;
    result
}

/// 在选定本地根内创建目标目录，只接受普通目录并逐级检查边界。
fn prepare_local_directory(root: &Path, parts: &[&str]) -> AppResult<()> {
    if fs::canonicalize(root)? != root {
        return Err(changed_file());
    }
    let mut current = root.to_owned();
    for part in parts {
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if let Err(error) = fs::create_dir(&current) {
                    if error.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(error.into());
                    }
                }
            }
            Err(error) => return Err(error.into()),
        }
        let metadata = fs::symlink_metadata(&current)?;
        if !metadata.is_dir() || local_link(&metadata) || fs::canonicalize(&current)? != current {
            return Err(AppError::invalid_input("同步目标不是原目录或包含链接"));
        }
    }
    Ok(())
}

/// 为同步创建普通目标目录，路径始终相对于已预览的本地或远端根。
#[tauri::command]
pub async fn ssh_sync_prepare_directory(
    window: WebviewWindow,
    manager: State<'_, SessionManager>,
    session_id: String,
    root: String,
    relative: String,
    remote: bool,
) -> AppResult<()> {
    tunnels::main_window(&window)?;
    let parts: Vec<&str> = relative.split('/').collect();
    if parts.len() > MAX_DEPTH || parts.iter().any(|part| !valid_name(part)) {
        return Err(AppError::invalid_input("同步目标目录名无效"));
    }
    if !remote {
        return tokio::task::spawn_blocking(move || {
            prepare_local_directory(
                &PathBuf::from(root),
                &relative.split('/').collect::<Vec<_>>(),
            )
        })
        .await
        .map_err(|_| AppError::internal("创建本地同步目录失败"))?;
    }
    let session = manager.get(&session_id).await?;
    let sftp = session.open_sftp().await?;
    let result = async {
        if sftp.canonicalize(&root).await.map_err(sftp_error)? != root {
            return Err(changed_file());
        }
        let mut current = root;
        for part in parts {
            current = remote_child(&current, part);
            match sftp.symlink_metadata(&current).await {
                Ok(_) => {}
                Err(SftpError::Status(ref status))
                    if status.status_code == StatusCode::NoSuchFile =>
                {
                    sftp.create_dir(&current).await.map_err(sftp_error)?;
                }
                Err(error) => return Err(sftp_error(error)),
            }
            let metadata = sftp.symlink_metadata(&current).await.map_err(sftp_error)?;
            if !metadata.is_dir()
                || metadata.is_symlink()
                || sftp.canonicalize(&current).await.map_err(sftp_error)? != current
            {
                return Err(AppError::invalid_input("同步目标不是原目录或包含链接"));
            }
        }
        Ok(())
    }
    .await;
    let _ = sftp.close().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glob_matching_is_root_relative_and_double_star_spans_directories() {
        let pattern = |input: &str| input.split('/').map(str::to_owned).collect::<Vec<_>>();
        assert!(matches_path(&pattern("**/*.txt"), "notes.txt"));
        assert!(matches_path(&pattern("**/*.txt"), "docs/2026/notes.txt"));
        assert!(!matches_path(&pattern("*.txt"), "docs/notes.txt"));
        assert!(matches_path(&pattern("cache/**"), "cache"));
        assert!(matches_path(&pattern("**/data?.csv"), "a/data甲.csv"));
        assert!(!matches_path(&pattern("**/data?.csv"), "a/data.csv"));
    }

    #[test]
    fn local_scan_prunes_excluded_subtrees_and_keeps_unmatched_parent_metadata() {
        let scratch = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(scratch.path()).unwrap();
        fs::create_dir(root.join("cache")).unwrap();
        fs::create_dir(root.join("docs")).unwrap();
        fs::write(root.join("cache/large.txt"), b"ignored").unwrap();
        fs::write(root.join("docs/readme.txt"), b"included").unwrap();
        let filters = Filters::new(&SyncOptions {
            include: vec!["**/*.txt".into()],
            exclude: vec!["cache/**".into()],
            checksum: false,
        })
        .unwrap();
        let entries = local_tree(&root, &filters).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries
            .iter()
            .any(|entry| entry.path == "docs" && entry.included == Some(false)));
        assert!(entries
            .iter()
            .any(|entry| entry.path == "docs/readme.txt" && entry.included == Some(true)));
    }

    #[test]
    fn target_directory_preparation_is_idempotent_and_preserves_regular_files() {
        let scratch = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(scratch.path()).unwrap();
        prepare_local_directory(&root, &["one", "two"]).unwrap();
        prepare_local_directory(&root, &["one", "two"]).unwrap();
        fs::write(root.join("one/file"), b"keep").unwrap();
        assert!(prepare_local_directory(&root, &["one", "file"]).is_err());
        assert_eq!(fs::read(root.join("one/file")).unwrap(), b"keep");
    }

    #[tokio::test]
    async fn sha256_reader_rejects_size_drift() {
        assert_eq!(
            hash_file(&b"hello"[..], 5).await.unwrap(),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        assert!(hash_file(&b"hello"[..], 4).await.is_err());
        assert!(hash_file(&b"hello"[..], 6).await.is_err());
    }
}

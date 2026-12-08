//! 通过 SFTP 重命名实现远端回收站。记录先于源项目移动，断线后可从远端重新读取。

use futures_util::{stream, StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::{
    create_private_directory, is_missing, join_path, sftp_error, stat_path, FileAttributes,
    FileKind, OpenFlags, SftpSession, SshError, SshResult, SshSession,
};

const DIRECTORY_NAME: &str = ".miraihub-trash";
const MANIFEST_NAME: &str = "entry.json";
const PAYLOAD_NAME: &str = "payload";
const MANIFEST_VERSION: u32 = 1;
const MAX_MANIFEST_BYTES: u64 = 64 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u32,
    original_path: String,
    trashed_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTrashEntry {
    id: String,
    name: String,
    original_path: String,
    kind: FileKind,
    trashed_at: i64,
}

/// 将源项目移动到远端回收站，不使用跨文件系统的复制再删除。
pub async fn trash_path(
    session: &SshSession,
    path: &str,
    trash_directory: Option<&str>,
) -> SshResult<RemoteTrashEntry> {
    let sftp = session.open_sftp().await?;
    let result = async {
        let root = resolve_root(&sftp, trash_directory).await?;
        move_to_trash(&sftp, &root, path).await
    }
    .await;
    let _ = sftp.close().await;
    result
}

/// 从当前 SSH 帐户的远端目录读取可恢复项目。
pub async fn list_trash(
    session: &SshSession,
    trash_directory: Option<&str>,
) -> SshResult<Vec<RemoteTrashEntry>> {
    let sftp = session.open_sftp().await?;
    let result = async {
        let root = resolve_root(&sftp, trash_directory).await?;
        list_entries(&sftp, &root).await
    }
    .await;
    let _ = sftp.close().await;
    result
}

/// 按远端持久化的记录恢复项目，在原路径存在时保留两边文件。
pub async fn restore_trash(
    session: &SshSession,
    id: &str,
    trash_directory: Option<&str>,
) -> SshResult<String> {
    let sftp = session.open_sftp().await?;
    let result = async {
        let root = resolve_root(&sftp, trash_directory).await?;
        restore_entry(&sftp, &root, id).await
    }
    .await;
    let _ = sftp.close().await;
    result
}

/// 校验绝对路径并拆分末项。斜杠是远端分隔符，Unix 文件名可包含字面反斜杠。
fn split_absolute(path: &str) -> SshResult<(&str, &str)> {
    if !path.starts_with('/')
        || path.contains('\0')
        || path.split('/').any(|part| matches!(part, "." | ".."))
    {
        return Err(SshError::InvalidInput(
            "回收站操作需要有效的远端绝对路径".into(),
        ));
    }
    let (parent, name) = path
        .trim_end_matches('/')
        .rsplit_once('/')
        .ok_or_else(|| SshError::InvalidInput("不能对根目录执行回收站操作".into()))?;
    Ok((if parent.is_empty() { "/" } else { parent }, name))
}

/// 只规范化父目录，末尾的符号链接仍作为独立目录项处理。
async fn canonical_leaf(sftp: &SftpSession, path: &str) -> SshResult<String> {
    let (parent, name) = split_absolute(path)?;
    let parent = sftp.canonicalize(parent).await.map_err(sftp_error)?;
    Ok(join_path(&parent, name))
}

/// 选定专用回收站；远端支持家目录扩展时使用家目录，否则沿用 SFTP 起始目录。
async fn resolve_root(sftp: &SftpSession, custom: Option<&str>) -> SshResult<String> {
    if let Some(custom) = custom {
        return canonical_leaf(sftp, custom).await;
    }
    let home = match sftp.expand_path("~").await.map_err(sftp_error)? {
        Some(home) => home,
        None => sftp.canonicalize(".").await.map_err(sftp_error)?,
    };
    Ok(join_path(&home, DIRECTORY_NAME))
}

/// 拒绝把回收站本身、其中的项目或包含回收站的父目录再次移入回收站。
fn disjoint(path: &str, root: &str) -> bool {
    path != root
        && !path
            .strip_prefix(root)
            .is_some_and(|suffix| suffix.starts_with('/'))
        && !root
            .strip_prefix(path)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

/// 只接受程序生成的十六进制记录名，保持编号与远端路径的边界。
fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

/// 验证回收站根目录没有符号链接，且只有所属帐号可以写入。
async fn root_exists(sftp: &SftpSession, root: &str) -> SshResult<bool> {
    match stat_path(sftp, root).await? {
        None => Ok(false),
        Some(attrs)
            if attrs.file_type().is_dir()
                && attrs.permissions.is_some_and(|mode| mode & 0o022 == 0) =>
        {
            Ok(true)
        }
        Some(_) => Err(SshError::InvalidInput(format!(
            "回收站位置须为帐号专用的普通目录：{root}"
        ))),
    }
}

/// 写入并提交独占的恢复记录，所有写入完成后才允许移动源项目。
async fn write_manifest(sftp: &SftpSession, path: &str, manifest: &Manifest) -> SshResult<()> {
    let json = serde_json::to_vec(manifest).map_err(|error| SshError::Sftp(error.to_string()))?;
    if json.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(SshError::InvalidInput("回收站记录过长".into()));
    }
    let mut mode = FileAttributes::empty();
    mode.permissions = Some(0o600);
    let mut file = sftp
        .open_with_flags_and_attributes(
            path,
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
            mode,
        )
        .await
        .map_err(sftp_error)?;
    file.write_all(&json).await?;
    file.flush().await?;
    file.sync_all().await.map_err(sftp_error)?;
    file.shutdown().await?;
    Ok(())
}

/// 根据清单构建界面项目，恢复路径必须与回收站互不重叠。
fn describe(
    id: &str,
    root: &str,
    manifest: Manifest,
    attrs: &FileAttributes,
) -> SshResult<RemoteTrashEntry> {
    let (_, name) = split_absolute(&manifest.original_path)?;
    if manifest.version != MANIFEST_VERSION || !disjoint(&manifest.original_path, root) {
        return Err(SshError::InvalidInput("回收站恢复记录无效".into()));
    }
    let file_type = attrs.file_type();
    let kind = if file_type.is_dir() {
        FileKind::Directory
    } else if file_type.is_symlink() {
        FileKind::Symlink
    } else if file_type.is_file() {
        FileKind::File
    } else {
        FileKind::Other
    };
    Ok(RemoteTrashEntry {
        id: id.to_owned(),
        name: name.to_owned(),
        original_path: manifest.original_path,
        kind,
        trashed_at: manifest.trashed_at,
    })
}

/// 清理空记录，即使遇到不确定的网络状态也不删除可能仍在的载荷。
async fn clear_empty_entry(sftp: &SftpSession, directory: &str) {
    let _ = sftp.remove_file(join_path(directory, MANIFEST_NAME)).await;
    let _ = sftp.remove_dir(directory).await;
}

/// 完成记录提交后重命名。未收到成功响应时，只清理已经确认没有载荷的记录。
async fn move_to_trash(sftp: &SftpSession, root: &str, path: &str) -> SshResult<RemoteTrashEntry> {
    let source = canonical_leaf(sftp, path).await?;
    if !disjoint(&source, root) {
        return Err(SshError::InvalidInput(
            "无法将回收站或相邻的上级目录移入回收站".into(),
        ));
    }
    let attrs = sftp.symlink_metadata(&source).await.map_err(sftp_error)?;
    if !root_exists(sftp, root).await? {
        if let Err(error) = create_private_directory(sftp, root).await {
            if !root_exists(sftp, root).await.unwrap_or(false) {
                return Err(error);
            }
        }
    }

    let id = format!("{:032x}", rand::random::<u128>());
    let directory = join_path(root, &id);
    let manifest = Manifest {
        version: MANIFEST_VERSION,
        original_path: source.clone(),
        trashed_at: chrono::Utc::now().timestamp_millis(),
    };
    create_private_directory(sftp, &directory).await?;
    if let Err(error) = write_manifest(sftp, &join_path(&directory, MANIFEST_NAME), &manifest).await
    {
        clear_empty_entry(sftp, &directory).await;
        return Err(error);
    }

    let payload = join_path(&directory, PAYLOAD_NAME);
    if let Err(error) = sftp.rename(&source, &payload).await {
        match stat_path(sftp, &payload).await {
            Ok(Some(actual)) => return describe(&id, root, manifest, &actual),
            Ok(None) => clear_empty_entry(sftp, &directory).await,
            Err(_) => {}
        }
        return Err(SshError::Sftp(format!(
            "无法移入回收站 {root}，请检查权限以及源项目和回收站是否位于同一文件系统：{error}"
        )));
    }
    describe(&id, root, manifest, &attrs)
}

/// 只读取存在载荷的私有记录；恢复中的记录已经没有载荷，视为完成。
async fn read_entry(
    sftp: &SftpSession,
    root: &str,
    id: &str,
) -> SshResult<Option<RemoteTrashEntry>> {
    let directory = join_path(root, id);
    let Some(folder) = stat_path(sftp, &directory).await? else {
        return Ok(None);
    };
    if !folder.file_type().is_dir() || !folder.permissions.is_some_and(|mode| mode & 0o022 == 0) {
        return Err(SshError::InvalidInput("回收站项目目录无效".into()));
    }
    let Some(payload) = stat_path(sftp, &join_path(&directory, PAYLOAD_NAME)).await? else {
        return Ok(None);
    };
    let manifest_path = join_path(&directory, MANIFEST_NAME);
    let Some(info) = stat_path(sftp, &manifest_path).await? else {
        return Ok(None);
    };
    if !info.file_type().is_file() || info.len() > MAX_MANIFEST_BYTES {
        return Err(SshError::InvalidInput("回收站恢复记录无效".into()));
    }
    let file = match sftp.open(&manifest_path).await {
        Ok(file) => file,
        Err(error) if is_missing(&error) => return Ok(None),
        Err(error) => return Err(sftp_error(error)),
    };
    let mut json = Vec::new();
    file.take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut json)
        .await?;
    if json.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(SshError::InvalidInput("回收站恢复记录无效".into()));
    }
    let manifest = serde_json::from_slice(&json)
        .map_err(|_| SshError::InvalidInput("回收站恢复记录无法读取".into()))?;
    describe(id, root, manifest, &payload).map(Some)
}

/// 并行读取各项目记录。有损坏的项目仍保留载荷，可以通过远端路径手动查看。
async fn list_entries(sftp: &SftpSession, root: &str) -> SshResult<Vec<RemoteTrashEntry>> {
    if !root_exists(sftp, root).await? {
        return Ok(Vec::new());
    }
    let ids = sftp
        .read_dir(root)
        .await
        .map_err(sftp_error)?
        .map(|entry| entry.file_name())
        .filter(|id| valid_id(id));
    let mut items: Vec<_> = stream::iter(ids)
        .map(|id| async move {
            match read_entry(sftp, root, &id).await {
                Err(SshError::InvalidInput(error)) => {
                    log::warn!("跳过回收站记录 {id}：{error}");
                    Ok(None)
                }
                result => result,
            }
        })
        .buffer_unordered(12)
        .try_filter_map(|entry| async move { Ok(entry) })
        .try_collect()
        .await?;
    items.sort_unstable_by(|a, b| {
        b.trashed_at
            .cmp(&a.trashed_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(items)
}

/// 恢复只写原位置，拒绝父路径被重新定向、重名和目录缺失。
async fn restore_entry(sftp: &SftpSession, root: &str, id: &str) -> SshResult<String> {
    if !valid_id(id) || !root_exists(sftp, root).await? {
        return Err(SshError::InvalidInput("未找到可恢复的回收站项目".into()));
    }
    let entry = read_entry(sftp, root, id)
        .await?
        .ok_or_else(|| SshError::InvalidInput("未找到可恢复的回收站项目".into()))?;
    let destination = canonical_leaf(sftp, &entry.original_path).await?;
    if destination != entry.original_path {
        return Err(SshError::InvalidInput(
            "原目录已指向其他位置，无法还原此项目".into(),
        ));
    }
    if stat_path(sftp, &destination).await?.is_some() {
        return Err(SshError::RemoteFileExists(destination));
    }
    let directory = join_path(root, id);
    // 普通 SFTP RENAME 拒绝覆盖，保护预检查之后被其他操作占用的路径。
    if let Err(error) = sftp
        .rename(join_path(&directory, PAYLOAD_NAME), &destination)
        .await
    {
        if matches!(stat_path(sftp, &destination).await, Ok(Some(_))) {
            return Err(SshError::RemoteFileExists(destination));
        }
        return Err(sftp_error(error));
    }
    clear_empty_entry(sftp, &directory).await;
    Ok(destination)
}

#[cfg(test)]
mod tests {
    use super::super::sftp_test::open_server;
    use super::*;

    #[test]
    fn refuses_traversal_and_overlapping_trash_paths() {
        assert!(split_absolute("/").is_err());
        assert!(split_absolute("/var/../file").is_err());
        assert!(split_absolute("relative").is_err());
        assert_eq!(
            split_absolute(r"/data/file\name").unwrap(),
            ("/data", r"file\name")
        );
        assert!(!valid_id("../other"));
        assert!(valid_id("00000000000000000000000000000001"));
        assert!(!disjoint("/data", "/data/trash"));
        assert!(!disjoint("/data/trash/file", "/data/trash"));
        assert!(disjoint("/data/trash-notes", "/data/trash"));
    }

    #[tokio::test]
    #[ignore = "requires MIRAIHUB_TEST_SFTP_SERVER pointing to an OpenSSH sftp-server executable"]
    async fn openssh_restore_after_reconnect_preserves_conflicts() {
        let executable = std::env::var("MIRAIHUB_TEST_SFTP_SERVER").unwrap();
        let base = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(base.path().join("folder/subdir")).unwrap();
        std::fs::write(base.path().join("folder/subdir/data"), b"nested").unwrap();
        std::fs::write(base.path().join("notes.txt"), b"original").unwrap();

        let (_first, sftp) = open_server(&executable, base.path()).await;
        let workspace = sftp.canonicalize(".").await.unwrap();
        let root = join_path(&workspace, DIRECTORY_NAME);
        assert!(list_entries(&sftp, &root).await.unwrap().is_empty());
        assert!(!base.path().join(DIRECTORY_NAME).exists());
        assert!(move_to_trash(&sftp, &root, &workspace).await.is_err());

        let file = move_to_trash(&sftp, &root, &join_path(&workspace, "notes.txt"))
            .await
            .unwrap();
        let folder = move_to_trash(&sftp, &root, &join_path(&workspace, "folder"))
            .await
            .unwrap();
        assert_eq!(file.kind, FileKind::File);
        assert_eq!(folder.kind, FileKind::Directory);
        assert!(!base.path().join("notes.txt").exists());
        assert!(!base.path().join("folder").exists());

        let pending = join_path(&root, "00000000000000000000000000000001");
        create_private_directory(&sftp, &pending).await.unwrap();
        write_manifest(
            &sftp,
            &join_path(&pending, MANIFEST_NAME),
            &Manifest {
                version: MANIFEST_VERSION,
                original_path: join_path(&workspace, "pending"),
                trashed_at: 0,
            },
        )
        .await
        .unwrap();
        sftp.close().await.unwrap();

        let (_second, sftp) = open_server(&executable, base.path()).await;
        let entries = list_entries(&sftp, &root).await.unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().any(|item| item.id == file.id));
        assert!(entries.iter().any(|item| item.id == folder.id));

        std::fs::write(base.path().join("notes.txt"), b"conflict").unwrap();
        assert!(
            matches!(restore_entry(&sftp, &root, &file.id).await, Err(SshError::RemoteFileExists(path)) if path == file.original_path)
        );
        assert_eq!(
            std::fs::read(base.path().join("notes.txt")).unwrap(),
            b"conflict"
        );
        assert_eq!(list_entries(&sftp, &root).await.unwrap().len(), 2);

        std::fs::remove_file(base.path().join("notes.txt")).unwrap();
        assert_eq!(
            restore_entry(&sftp, &root, &file.id).await.unwrap(),
            file.original_path
        );
        assert_eq!(
            restore_entry(&sftp, &root, &folder.id).await.unwrap(),
            folder.original_path
        );
        assert_eq!(
            std::fs::read(base.path().join("notes.txt")).unwrap(),
            b"original"
        );
        assert_eq!(
            std::fs::read(base.path().join("folder/subdir/data")).unwrap(),
            b"nested"
        );
        assert!(list_entries(&sftp, &root).await.unwrap().is_empty());
    }
}

//! 目录传输的私有暂存约定。落位前，目标名下不会出现不完整的目录树。

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::{
    create_private_directory, join_path, sftp_error, stat_path, validate_local_download_target,
    validate_tree_root, FileAttributes, OpenFlags, SftpSession, SshError, SshResult,
};

const MARKER_NAME: &str = "plan.sha256";
const PAYLOAD_NAME: &str = "content";
const MARKER_BYTES: u64 = 64;

pub(super) struct RemoteFolderStage {
    pub directory: String,
    pub content: String,
    pub destination: String,
}

pub(super) struct LocalFolderStage {
    pub directory: PathBuf,
    pub content: PathBuf,
}

/// 绑定源路径、目标路径和目录结构。扫描顺序变化不会影响重试。
pub(super) fn plan_fingerprint(
    source: &str,
    destination: &str,
    mut entries: Vec<(&str, bool, u64)>,
) -> SshResult<String> {
    entries.sort_unstable();
    let data = serde_json::to_vec(&(1, source, destination, entries))
        .map_err(|error| SshError::InvalidInput(error.to_string()))?;
    Ok(format!("{:x}", Sha256::digest(data)))
}

/// 使用任务 ID 的摘要分配稳定的暂存名，避免用户路径过长或 ID 中的路径分隔符。
fn stage_name(direction: &str, task_id: &str) -> String {
    format!(
        ".miraihub-{direction}-{:x}.part",
        Sha256::digest(task_id.as_bytes())
    )
}

/// 给变化的源目录或未知归属的暂存文件返回明确错误，保留现有文件供用户处理。
fn unrelated_stage() -> SshError {
    SshError::InvalidInput("目录传输的源或目标已变化，无法使用原断点，请重新创建传输任务".into())
}

/// 仅接受属于当前任务和当前目录计划的远端暂存目录。
pub(super) async fn prepare_remote_stage(
    sftp: &SftpSession,
    destination: &str,
    task_id: &str,
    fingerprint: &str,
    resume: bool,
) -> SshResult<RemoteFolderStage> {
    validate_tree_root(destination)?;
    let (parent, name) = destination
        .trim_end_matches('/')
        .rsplit_once('/')
        .ok_or_else(|| SshError::InvalidInput("目录传输需要绝对目标路径".into()))?;
    if name == "." || name.contains('\0') {
        return Err(SshError::InvalidInput("目录传输需要有效目标路径".into()));
    }
    let parent = sftp
        .canonicalize(if parent.is_empty() { "/" } else { parent })
        .await
        .map_err(sftp_error)?;
    let destination = join_path(&parent, name);
    if stat_path(sftp, &destination).await?.is_some() {
        return Err(SshError::RemoteFileExists(destination));
    }

    let directory = join_path(&parent, &stage_name("upload", task_id));
    let marker = join_path(&directory, MARKER_NAME);
    if let Some(attrs) = stat_path(sftp, &directory).await? {
        if !resume
            || !attrs.file_type().is_dir()
            || !attrs.permissions.is_some_and(|mode| mode & 0o022 == 0)
        {
            return Err(unrelated_stage());
        }
        let marker_meta = stat_path(sftp, &marker)
            .await?
            .ok_or_else(unrelated_stage)?;
        if !marker_meta.file_type().is_file() || marker_meta.len() != MARKER_BYTES {
            return Err(unrelated_stage());
        }
        let file = sftp.open(&marker).await.map_err(sftp_error)?;
        let mut saved = Vec::new();
        file.take(MARKER_BYTES + 1).read_to_end(&mut saved).await?;
        if saved != fingerprint.as_bytes() {
            return Err(unrelated_stage());
        }
    } else {
        create_private_directory(sftp, &directory).await?;
        let result = async {
            let mut attrs = FileAttributes::empty();
            attrs.permissions = Some(0o600);
            let mut file = sftp
                .open_with_flags_and_attributes(
                    &marker,
                    OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                    attrs,
                )
                .await
                .map_err(sftp_error)?;
            file.write_all(fingerprint.as_bytes()).await?;
            file.shutdown().await?;
            Ok(())
        }
        .await;
        if let Err(error) = result {
            let _ = sftp.remove_file(&marker).await;
            let _ = sftp.remove_dir(&directory).await;
            return Err(error);
        }
    }
    let content = join_path(&directory, PAYLOAD_NAME);
    Ok(RemoteFolderStage {
        directory,
        content,
        destination,
    })
}

/// 重命名完整的远端目录。最终名称在上传期间被占用时保留两边数据。
pub(super) async fn publish_remote_stage(
    sftp: &SftpSession,
    stage: &RemoteFolderStage,
) -> SshResult<()> {
    if let Err(error) = sftp.rename(&stage.content, &stage.destination).await {
        if matches!(stat_path(sftp, &stage.destination).await, Ok(Some(_))) {
            return Err(SshError::RemoteFileExists(stage.destination.clone()));
        }
        return Err(sftp_error(error));
    }
    let _ = sftp
        .remove_file(join_path(&stage.directory, MARKER_NAME))
        .await;
    let _ = sftp.remove_dir(&stage.directory).await;
    Ok(())
}

/// 校验本地私有暂存目录归属，保证重试只重用当前任务的断点。
pub(super) async fn prepare_local_stage(
    destination: &Path,
    task_id: &str,
    fingerprint: &str,
    resume: bool,
) -> SshResult<LocalFolderStage> {
    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or_else(|| SshError::InvalidInput("请选择本地保存目录".into()))?;
    tokio::fs::create_dir_all(parent).await?;
    let directory = parent.join(stage_name("download", task_id));
    let marker = directory.join(MARKER_NAME);
    validate_local_download_target(&directory, true, true)?;
    match tokio::fs::symlink_metadata(&directory).await {
        Ok(_) => {
            if !resume {
                return Err(unrelated_stage());
            }
            validate_local_download_target(&marker, true, false)?;
            let info = tokio::fs::symlink_metadata(&marker).await?;
            if !info.is_file() || info.len() != MARKER_BYTES {
                return Err(unrelated_stage());
            }
            let mut saved = Vec::new();
            tokio::fs::File::open(&marker)
                .await?
                .take(MARKER_BYTES + 1)
                .read_to_end(&mut saved)
                .await?;
            if saved != fingerprint.as_bytes() {
                return Err(unrelated_stage());
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            #[cfg(unix)]
            let builder = {
                let mut builder = std::fs::DirBuilder::new();
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
                builder
            };
            #[cfg(not(unix))]
            let builder = std::fs::DirBuilder::new();
            builder.create(&directory)?;
            let result: std::io::Result<()> = async {
                let mut file = tokio::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&marker)
                    .await?;
                file.write_all(fingerprint.as_bytes()).await?;
                file.sync_all().await
            }
            .await;
            if let Err(error) = result {
                let _ = tokio::fs::remove_file(&marker).await;
                let _ = tokio::fs::remove_dir(&directory).await;
                return Err(error.into());
            }
        }
        Err(error) => return Err(error.into()),
    }
    let content = directory.join(PAYLOAD_NAME);
    Ok(LocalFolderStage { directory, content })
}

/// 使用平台原子重命名发布本地目录，目标名称已存在时不会覆盖。
pub(super) async fn publish_local_stage(
    stage: &LocalFolderStage,
    destination: &Path,
) -> SshResult<()> {
    use super::super::workspace_files::local_copy::publish_copy;
    validate_local_download_target(destination, false, true)?;
    publish_copy(&stage.content, destination)?;
    let _ = tokio::fs::remove_file(stage.directory.join(MARKER_NAME)).await;
    let _ = tokio::fs::remove_dir(&stage.directory).await;
    Ok(())
}

/// 判断失败后是否应清理私有目录。续传任务仅在主动取消时丢弃断点。
pub(super) fn discard_stage(result: &SshResult<()>, resume: bool) -> bool {
    result.is_err() && (!resume || matches!(result, Err(SshError::TransferCancelled)))
}

#[cfg(test)]
mod tests {
    use super::super::{
        download_to_path, sftp_test::open_server, upload_inner, DownloadFileRequest,
        TransferManager, UploadFileRequest,
    };
    use super::*;
    use tauri::test::{mock_builder, mock_context, noop_assets};

    #[test]
    fn fingerprints_ignore_scan_order_but_preserve_path_type_and_size() {
        let original =
            plan_fingerprint("source", "target", vec![("a", false, 1), ("b", true, 0)]).unwrap();
        assert_eq!(
            original,
            plan_fingerprint("source", "target", vec![("b", true, 0), ("a", false, 1)]).unwrap()
        );
        assert_ne!(
            original,
            plan_fingerprint("source", "target", vec![("a", false, 2), ("b", true, 0)]).unwrap()
        );
        assert_ne!(
            original,
            plan_fingerprint("source", "other", vec![("a", false, 1), ("b", true, 0)]).unwrap()
        );
    }

    #[tokio::test]
    async fn local_stage_rejects_ownership_mismatch_and_existing_final_directory() {
        let workspace = tempfile::tempdir().unwrap();
        // macOS 的临时目录可能经过 /var 符号链接，下载校验需要真实路径。
        let root = std::fs::canonicalize(workspace.path()).unwrap();
        let target = root.join("target");
        let fingerprint = plan_fingerprint("source", "target", vec![]).unwrap();
        let stage = prepare_local_stage(&target, "task", &fingerprint, true)
            .await
            .unwrap();
        std::fs::create_dir(&stage.content).unwrap();
        std::fs::write(stage.content.join("file"), b"partial").unwrap();
        let resume = prepare_local_stage(&target, "task", &fingerprint, true)
            .await
            .unwrap();
        assert_eq!(resume.content, stage.content);
        let other = plan_fingerprint("other", "target", vec![]).unwrap();
        assert!(prepare_local_stage(&target, "task", &other, true)
            .await
            .is_err());
        std::fs::create_dir(&target).unwrap();
        assert!(publish_local_stage(&stage, &target).await.is_err());
        assert_eq!(
            std::fs::read(stage.content.join("file")).unwrap(),
            b"partial"
        );
        assert!(std::fs::read_dir(target).unwrap().next().is_none());
    }

    #[tokio::test]
    #[ignore = "requires MIRAIHUB_TEST_SFTP_SERVER pointing to an OpenSSH sftp-server executable"]
    async fn openssh_directory_stages_reuse_verified_partial_files() {
        let executable = std::env::var("MIRAIHUB_TEST_SFTP_SERVER").unwrap();
        let local = tempfile::tempdir().unwrap();
        let remote = tempfile::tempdir().unwrap();
        let bytes: Vec<_> = (0..32_768).map(|i| (i % 251) as u8).collect();
        let local_file = local.path().join("data.bin");
        std::fs::write(&local_file, &bytes).unwrap();
        let app = mock_builder().build(mock_context(noop_assets())).unwrap();
        let manager = TransferManager::new();
        let (_process, sftp) = open_server(&executable, remote.path()).await;
        let root = sftp.canonicalize(".").await.unwrap();
        let upload_target = join_path(&root, "uploaded");
        let fingerprint = plan_fingerprint(
            "source",
            &upload_target,
            vec![("data.bin", false, bytes.len() as u64)],
        )
        .unwrap();
        let first = prepare_remote_stage(&sftp, &upload_target, "upload", &fingerprint, true)
            .await
            .unwrap();
        let stage_file = join_path(&first.content, "data.bin");
        sftp.create_dir(&first.content).await.unwrap();
        let mut partial = sftp.create(&stage_file).await.unwrap();
        partial.write_all(&bytes[..513]).await.unwrap();
        partial.shutdown().await.unwrap();
        let stage = prepare_remote_stage(&sftp, &upload_target, "upload", &fingerprint, true)
            .await
            .unwrap();
        assert_eq!(stage.content, first.content);
        let control = manager.begin("upload", 0).await.unwrap();
        let size = bytes.len() as u64;
        let upload = UploadFileRequest {
            session_id: "test".into(),
            task_id: "upload".into(),
            local_path: local_file.to_string_lossy().into_owned(),
            remote_path: stage_file,
            overwrite: false,
            resume: true,
            preserve_mtime: false,
            buffer_size_kb: 32,
            concurrency: 1,
        };
        upload_inner(
            app.handle(),
            &sftp,
            &upload,
            &control,
            size,
            true,
            Some(size),
        )
        .await
        .unwrap();
        assert!(!remote.path().join("uploaded").exists());
        assert_eq!(control.progress().0, size);

        std::fs::create_dir(remote.path().join("uploaded")).unwrap();
        assert!(matches!(
            publish_remote_stage(&sftp, &stage).await,
            Err(SshError::RemoteFileExists(_))
        ));
        assert!(std::fs::read_dir(remote.path().join("uploaded"))
            .unwrap()
            .next()
            .is_none());
        std::fs::remove_dir(remote.path().join("uploaded")).unwrap();
        publish_remote_stage(&sftp, &stage).await.unwrap();
        assert_eq!(
            std::fs::read(remote.path().join("uploaded/data.bin")).unwrap(),
            bytes
        );

        let final_path = std::fs::canonicalize(local.path())
            .unwrap()
            .join("downloaded");
        let fingerprint = plan_fingerprint(
            &upload_target,
            &final_path.to_string_lossy(),
            vec![("", true, 0), ("data.bin", false, size)],
        )
        .unwrap();
        let stage = prepare_local_stage(&final_path, "download", &fingerprint, true)
            .await
            .unwrap();
        std::fs::create_dir(&stage.content).unwrap();
        let partial = stage.content.join("data.bin");
        std::fs::write(&partial, b"corrupt prefix").unwrap();
        let download = DownloadFileRequest {
            session_id: "test".into(),
            task_id: "download".into(),
            remote_path: upload_target,
            local_path: final_path.to_string_lossy().into_owned(),
            into_directory: false,
            overwrite: false,
            resume: true,
            preserve_mtime: false,
            buffer_size_kb: 32,
        };
        let retry = manager.begin("download-first", 0).await.unwrap();
        assert!(
            download_to_path(app.handle(), &sftp, &download, &final_path, &retry)
                .await
                .is_err()
        );
        assert!(!final_path.exists());
        assert_eq!(std::fs::read(&partial).unwrap(), b"corrupt prefix");
        std::fs::write(partial, &bytes[..997]).unwrap();
        let retry = manager.begin("download-retry", 0).await.unwrap();
        download_to_path(app.handle(), &sftp, &download, &final_path, &retry)
            .await
            .unwrap();
        assert_eq!(std::fs::read(final_path.join("data.bin")).unwrap(), bytes);
        assert_eq!(retry.progress().0, size);
        assert!(!stage.directory.exists());
    }
}

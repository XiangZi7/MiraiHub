use super::{
    emit_transfer, is_missing, join_path, plan_remote_tree, sftp_error, transfer_buffer_size,
    validate_copy_destination, validate_tree_root, FileAttributes, OpenFlags, SftpSession,
    SshError, SshResult, SshSession, TransferControl, TransferEvent, TransferManager,
};
use crate::ssh::models::{RemoteCopyRequest, SshConfig};
use crate::ssh::workspace_files::numbered_copy_name;
use tauri::AppHandle;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 按会话 ID 的固定顺序申请两端额度，双向同时复制时不会相互占住最后一个通道。
pub async fn copy_between_sessions(
    app: &AppHandle,
    source: &SshSession,
    target: &SshSession,
    transfers: &TransferManager,
    request: &RemoteCopyRequest,
) -> SshResult<String> {
    validate_tree_root(&request.source)?;
    validate_tree_root(&request.destination)?;
    if request.move_source && source.id() != target.id() {
        return Err(SshError::InvalidInput(
            "仅支持在同一 SSH 会话内移动文件".into(),
        ));
    }
    if request.auto_rename && request.overwrite {
        return Err(SshError::InvalidInput("自动改名和覆盖不能同时使用".into()));
    }
    let control = transfers.begin(&request.task_id, 0).await?;
    let result = async {
        let report = |done, total| {
            emit_transfer(app, TransferEvent::progress(&request.task_id, done, total));
        };
        if source.id() == target.id() {
            let slot = control.wait_for(source.reserve_transfer_channel()).await?;
            let sftp = source.open_transfer_sftp(slot).await?;
            let result = if request.move_source {
                move_path(&sftp, request, &control).await
            } else {
                copy_tree(&sftp, &sftp, request, true, &control, report).await
            };
            let _ = sftp.close().await;
            return result;
        }
        let source_first = source.id() < target.id();
        let (first, second) = if source_first {
            (source, target)
        } else {
            (target, source)
        };
        let first_slot = control.wait_for(first.reserve_transfer_channel()).await?;
        let second_slot = control.wait_for(second.reserve_transfer_channel()).await?;
        control.checkpoint().await?;
        let (a, b) = tokio::try_join!(
            first.open_transfer_sftp(first_slot),
            second.open_transfer_sftp(second_slot)
        )?;
        let (reader, writer) = if source_first { (&a, &b) } else { (&b, &a) };
        let same_host = same_endpoint(source.config(), target.config());
        let result = copy_tree(reader, writer, request, same_host, &control, report).await;
        let _ = tokio::join!(a.close(), b.close());
        result
    }
    .await;
    transfers.finish(&request.task_id).await;
    result
}

/// 两个会话可能连接到同一远端账户；比较代理和跳板，避免误认为不同服务器共享目录。
fn same_endpoint(left: &SshConfig, right: &SshConfig) -> bool {
    let same_proxy = match (&left.proxy, &right.proxy) {
        (Some(a), Some(b)) => {
            a.kind == b.kind
                && a.host.eq_ignore_ascii_case(&b.host)
                && a.port == b.port
                && a.username == b.username
        }
        (None, None) => true,
        _ => false,
    };
    left.host.eq_ignore_ascii_case(&right.host)
        && left.port == right.port
        && left.username == right.username
        && same_proxy
        && left.jump_hosts.len() == right.jump_hosts.len()
        && left
            .jump_hosts
            .iter()
            .zip(&right.jump_hosts)
            .all(|(a, b)| same_endpoint(a, b))
}

/// 查询实际目标类型，只有明确请求的普通文件替换可以覆盖已有路径。
async fn needs_replacement(
    sftp: &SftpSession,
    path: &str,
    source: &FileAttributes,
    overwrite: bool,
) -> SshResult<bool> {
    match sftp.symlink_metadata(path).await {
        Ok(target) if overwrite && source.file_type().is_file() && target.file_type().is_file() => {
            Ok(true)
        }
        Ok(_) => Err(SshError::RemoteFileExists(path.to_owned())),
        Err(error) if is_missing(&error) => Ok(false),
        Err(error) => Err(sftp_error(error)),
    }
}

/// 备份旧文件后替换；若提交失败且原路径无法恢复，保留备份并报告所在位置。
async fn replace_destination(sftp: &SftpSession, from: &str, to: &str) -> SshResult<()> {
    let (parent, _) = split_path(to)?;
    let backup = join_path(
        parent,
        &format!(".miraihub-{:032x}.backup", rand::random::<u128>()),
    );
    sftp.rename(to, &backup).await.map_err(sftp_error)?;
    let replaced = async {
        let previous = sftp.symlink_metadata(&backup).await.map_err(sftp_error)?;
        if !previous.file_type().is_file() {
            return Err(SshError::RemoteFileExists(to.to_owned()));
        }
        sftp.rename(from, to).await.map_err(sftp_error)
    }
    .await;
    if let Err(error) = replaced {
        if let Err(restore) = sftp.rename(&backup, to).await {
            return Err(SshError::Sftp(format!(
                "{error}；还原目标失败：{restore}，原文件保留于 {backup}"
            )));
        }
        return Err(error);
    }
    let _ = sftp.remove_file(&backup).await;
    Ok(())
}

/// 移动源文件或发布完整副本；同名被并发占用时重新分配编号。
async fn publish_path(
    writer: &SftpSession,
    from: &str,
    parent: &str,
    name: &str,
    attrs: &FileAttributes,
    request: &RemoteCopyRequest,
    control: &TransferControl,
) -> SshResult<String> {
    for sequence in 0..=u32::MAX {
        control.checkpoint().await?;
        let candidate = numbered_copy_name(name.as_ref(), attrs.file_type().is_dir(), sequence);
        let path = join_path(parent, &candidate.to_string_lossy());
        match needs_replacement(writer, &path, attrs, request.overwrite).await {
            Err(SshError::RemoteFileExists(_)) if request.auto_rename => continue,
            result => {
                let replace = result?;
                control.checkpoint().await?;
                if replace {
                    replace_destination(writer, from, &path).await?;
                    return Ok(path);
                }
            }
        }
        // SFTP v3 的普通 RENAME 拒绝覆盖，不使用 posix-rename 扩展。
        match writer.rename(from, &path).await {
            Ok(()) => return Ok(path),
            Err(error) => {
                if request.auto_rename
                    && matches!(
                        needs_replacement(writer, &path, attrs, false).await,
                        Err(SshError::RemoteFileExists(_))
                    )
                {
                    continue;
                }
                return Err(sftp_error(error));
            }
        }
    }
    Err(SshError::InvalidInput("没有可用的副本名称".into()))
}

/// 拆分远端路径，根目录的子项也使用明确的绝对父路径。
fn split_path(path: &str) -> SshResult<(&str, &str)> {
    let (parent, name) = path
        .trim_end_matches('/')
        .rsplit_once('/')
        .ok_or_else(|| SshError::InvalidInput("目标须为绝对路径".into()))?;
    if name.is_empty() || matches!(name, "." | "..") || name.contains('\0') {
        return Err(SshError::InvalidInput("无效的文件名".into()));
    }
    Ok((if parent.is_empty() { "/" } else { parent }, name))
}

/// 检查同一服务器上的目录关系，同时避免通过别名路径覆盖源文件本身。
async fn validate_source_target(
    reader: &SftpSession,
    request: &RemoteCopyRequest,
    target_parent: &str,
    target_name: &str,
    attrs: &FileAttributes,
) -> SshResult<()> {
    let (parent, name) = split_path(&request.source)?;
    let source_parent = reader.canonicalize(parent).await.map_err(sftp_error)?;
    let source = join_path(&source_parent, name);
    if attrs.file_type().is_dir() {
        validate_copy_destination(&source, target_parent)?;
    }
    if !request.auto_rename && source_parent == target_parent && name == target_name {
        return Err(SshError::InvalidInput("源路径和目标路径相同".into()));
    }
    Ok(())
}

/// 同会话移动通过一次远端重命名提交；取消只在提交前检查。
async fn move_path(
    sftp: &SftpSession,
    request: &RemoteCopyRequest,
    control: &TransferControl,
) -> SshResult<String> {
    let (parent, name) = split_path(&request.destination)?;
    let parent = sftp.canonicalize(parent).await.map_err(sftp_error)?;
    let source = sftp
        .symlink_metadata(&request.source)
        .await
        .map_err(sftp_error)?;
    validate_source_target(sftp, request, &parent, name, &source).await?;
    publish_path(
        sftp,
        &request.source,
        &parent,
        name,
        &source,
        request,
        control,
    )
    .await
}

/// 逐块中转到目标端的临时名称，整棵树完成后再改名，保留空目录和普通权限位。
pub(super) async fn copy_tree(
    reader: &SftpSession,
    writer: &SftpSession,
    request: &RemoteCopyRequest,
    same_host: bool,
    control: &TransferControl,
    report: impl Fn(u64, u64),
) -> SshResult<String> {
    let (parent, name) = split_path(&request.destination)?;
    let same_session = request.source_session_id == request.target_session_id;
    // 跨端复制的目标可能在 Windows 上，保留对歧义路径分量的保护。
    if !same_session && name.contains('\\') {
        return Err(SshError::InvalidInput("无效的目标文件名".into()));
    }
    let parent = writer.canonicalize(parent).await.map_err(sftp_error)?;
    let source = reader
        .symlink_metadata(&request.source)
        .await
        .map_err(sftp_error)?;
    if same_host {
        validate_source_target(reader, request, &parent, name, &source).await?;
    }
    if !request.auto_rename {
        needs_replacement(
            writer,
            &join_path(&parent, name),
            &source,
            request.overwrite,
        )
        .await?;
    }
    let tree = plan_remote_tree(reader, &request.source, control, same_session).await?;
    let root = &tree[0].attrs;
    if root.file_type() != source.file_type() {
        return Err(SshError::InvalidInput("源路径的文件类型已变化".into()));
    }
    let total = tree
        .iter()
        .filter(|entry| entry.attrs.file_type().is_file())
        .map(|entry| entry.attrs.len())
        .sum();
    control.set_total(total);
    report(0, total);
    let temp = join_path(
        &parent,
        &format!(".miraihub-{:032x}.part", rand::random::<u128>()),
    );
    let mut created = Vec::new();
    let mut buffer = vec![0; transfer_buffer_size(request.buffer_size_kb)];
    let result = async {
        for entry in &tree {
            control.checkpoint().await?;
            let path = if entry.relative.is_empty() {
                temp.clone()
            } else {
                join_path(&temp, &entry.relative)
            };
            let directory = entry.attrs.file_type().is_dir();
            if directory {
                writer.create_dir(&path).await.map_err(sftp_error)?;
                created.push((path.clone(), directory));
                if entry.relative.is_empty() {
                    let mut private = FileAttributes::empty();
                    private.permissions = Some(0o700);
                    writer
                        .set_metadata(&path, private)
                        .await
                        .map_err(sftp_error)?;
                }
                continue;
            }
            if entry.attrs.file_type().is_symlink() {
                let target = reader
                    .read_link(&entry.remote_path)
                    .await
                    .map_err(sftp_error)?;
                writer.symlink(&path, target).await.map_err(sftp_error)?;
                created.push((path, directory));
                continue;
            }
            let mut input = reader.open(&entry.remote_path).await.map_err(sftp_error)?;
            let mut private = FileAttributes::empty();
            private.permissions = Some(0o600);
            let mut output = writer
                .open_with_flags_and_attributes(
                    &path,
                    OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                    private,
                )
                .await
                .map_err(sftp_error)?;
            created.push((path, directory));
            let mut size = 0;
            loop {
                control.checkpoint().await?;
                let count = input.read(&mut buffer).await?;
                if count == 0 {
                    break;
                }
                output.write_all(&buffer[..count]).await?;
                size += count as u64;
                let done = control.add_transferred(count as u64);
                if control.should_report() {
                    report(done, total);
                }
            }
            output.shutdown().await?;
            if size != entry.attrs.len() {
                return Err(SshError::InvalidInput(format!(
                    "传输期间源文件大小发生变化：{}",
                    entry.remote_path
                )));
            }
        }
        // 最后由内向外恢复权限，避免只读目录阻止写入子项。
        for (entry, (path, directory)) in tree.iter().zip(&created).rev() {
            control.checkpoint().await?;
            if entry.attrs.file_type().is_symlink() {
                continue;
            }
            let mut attrs = FileAttributes::empty();
            // 所有者和组不会跟随副本，不能继承 setuid 或 setgid。
            let permission_mask = if same_session && *directory {
                0o1777
            } else {
                0o777
            };
            attrs.permissions = entry.attrs.permissions.map(|mode| mode & permission_mask);
            attrs.atime = entry.attrs.atime;
            attrs.mtime = entry.attrs.mtime;
            writer.set_metadata(path, attrs).await.map_err(sftp_error)?;
        }
        control.checkpoint().await?;
        let candidate = publish_path(writer, &temp, &parent, name, root, request, control).await?;
        report(total, total);
        Ok(candidate)
    }
    .await;
    if result.is_err() {
        // 只回收本次成功创建的临时路径；最外层目录先恢复写权限。
        for (path, directory) in &created {
            if *directory {
                let mut attrs = FileAttributes::empty();
                attrs.permissions = Some(0o700);
                let _ = writer.set_metadata(path, attrs).await;
            }
        }
        for (path, directory) in created.iter().rev() {
            if *directory {
                let _ = writer.remove_dir(path).await;
            } else {
                let _ = writer.remove_file(path).await;
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::super::sftp_test::open_server;
    use super::*;
    use crate::ssh::files::{download_to_path, local_download_path};
    use crate::ssh::models::DownloadFileRequest;
    use crate::ssh::session::tests::config_with;
    use tauri::test::{mock_builder, mock_context, noop_assets};

    #[test]
    fn splits_remote_names_without_treating_backslashes_as_separators() {
        assert_eq!(
            split_path(r"/data/path\with\backslashes.txt").unwrap(),
            ("/data", r"path\with\backslashes.txt")
        );
        assert!(split_path("/data/..").is_err());
    }

    /// 只有账户与连接路线一致时才按同一服务器检查目标是否落在源目录内。
    #[test]
    fn distinguishes_duplicate_sessions_from_different_routes() {
        let mut first = config_with("node", "user", 22);
        let mut other = config_with("NODE", "user", 22);
        assert!(same_endpoint(&first, &other));
        other.username = "another-user".into();
        assert!(!same_endpoint(&first, &other));
        other.username = first.username.clone();
        first.jump_hosts.push(config_with("gateway-a", "user", 22));
        other.jump_hosts.push(config_with("gateway-b", "user", 22));
        assert!(!same_endpoint(&first, &other));
    }

    /// 显式指定 OpenSSH 的可执行文件，验证多块复制、自动创建空目录、下载及冲突保护。
    #[tokio::test]
    #[ignore = "requires MIRAIHUB_TEST_SFTP_SERVER pointing to an OpenSSH sftp-server executable"]
    async fn openssh_folder_copy_and_download() {
        let executable = std::env::var("MIRAIHUB_TEST_SFTP_SERVER").unwrap();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let local = tempfile::tempdir().unwrap();
        let folder = "folder with spaces";
        let source_folder = first.path().join(folder);
        std::fs::create_dir_all(source_folder.join("nested/empty")).unwrap();
        let bytes: Vec<_> = (0..250_000).map(|n| (n % 251) as u8).collect();
        std::fs::write(source_folder.join("nested/data.bin"), &bytes).unwrap();
        std::fs::write(source_folder.join(".hidden"), []).unwrap();
        let (_a, reader) = open_server(&executable, first.path()).await;
        let (_b, writer) = open_server(&executable, second.path()).await;
        let source = reader.canonicalize(folder).await.unwrap();
        let destination = join_path(&writer.canonicalize(".").await.unwrap(), folder);
        let mut copy = RemoteCopyRequest {
            source_session_id: "a".into(),
            target_session_id: "b".into(),
            source,
            destination,
            task_id: "copy".into(),
            auto_rename: false,
            overwrite: false,
            move_source: false,
            buffer_size_kb: 32,
        };
        let manager = TransferManager::new();
        let control = manager.begin("copy", 0).await.unwrap();
        copy_tree(&reader, &writer, &copy, false, &control, |_, _| {})
            .await
            .unwrap();
        let copied = second.path().join(folder);
        assert_eq!(
            std::fs::read(copied.join("nested/data.bin")).unwrap(),
            bytes
        );
        assert_eq!(
            std::fs::read(source_folder.join("nested/data.bin")).unwrap(),
            bytes
        );
        assert!(copied.join("nested/empty").is_dir());
        assert!(copied.join(".hidden").is_file());
        assert_eq!(control.progress(), (250_000, 250_000));
        assert!(matches!(
            copy_tree(&reader, &writer, &copy, false, &control, |_, _| {}).await,
            Err(SshError::RemoteFileExists(_))
        ));
        let download = DownloadFileRequest {
            session_id: "b".into(),
            task_id: "download".into(),
            remote_path: copy.destination,
            local_path: local.path().to_str().unwrap().into(),
            into_directory: true,
            overwrite: false,
            resume: true,
            preserve_mtime: false,
            buffer_size_kb: 32,
        };
        let final_path = local_download_path(&download).unwrap();
        assert_eq!(final_path, local.path().join(folder));
        let app = mock_builder().build(mock_context(noop_assets())).unwrap();
        let control = manager.begin("download", 0).await.unwrap();
        download_to_path(app.handle(), &writer, &download, &final_path, &control)
            .await
            .unwrap();
        assert!(final_path.join("nested/empty").is_dir());
        assert!(final_path.join(".hidden").is_file());
        assert_eq!(
            std::fs::read(final_path.join("nested/data.bin")).unwrap(),
            bytes
        );
        assert!(
            download_to_path(app.handle(), &writer, &download, &final_path, &control)
                .await
                .is_err()
        );
        copy.source = join_path(&copy.source, "nested/data.bin");
        copy.destination = join_path(&writer.canonicalize(".").await.unwrap(), "single.bin");
        let control = manager.begin("single", 0).await.unwrap();
        copy_tree(&reader, &writer, &copy, false, &control, |_, _| {})
            .await
            .unwrap();
        assert_eq!(
            std::fs::read(second.path().join("single.bin")).unwrap(),
            bytes
        );

        // 在探测与提交之间创建同名文件，失败时保留其内容并回收本次中转文件。
        copy.destination = join_path(&writer.canonicalize(".").await.unwrap(), "conflict");
        let conflict = second.path().join("conflict");
        let control = manager.begin("conflict", 0).await.unwrap();
        assert!(
            copy_tree(&reader, &writer, &copy, false, &control, |done, _| {
                if done == 0 {
                    std::fs::write(&conflict, b"existing").unwrap();
                }
            })
            .await
            .is_err()
        );
        assert_eq!(std::fs::read(conflict).unwrap(), b"existing");
        assert_eq!(std::fs::read_dir(second.path()).unwrap().count(), 3);

        // 明确覆盖只替换普通文件；已存在的目录及源文件保持完整。
        copy.overwrite = true;
        let control = manager.begin("overwrite", 0).await.unwrap();
        copy_tree(&reader, &writer, &copy, false, &control, |_, _| {})
            .await
            .unwrap();
        assert_eq!(
            std::fs::read(second.path().join("conflict")).unwrap(),
            bytes
        );
        assert_eq!(std::fs::read_dir(second.path()).unwrap().count(), 3);
        let target_root = writer.canonicalize(".").await.unwrap();
        assert!(replace_destination(
            &writer,
            &join_path(&target_root, "missing-stage"),
            &join_path(&target_root, "conflict")
        )
        .await
        .is_err());
        assert_eq!(
            std::fs::read(second.path().join("conflict")).unwrap(),
            bytes
        );
        assert_eq!(std::fs::read_dir(second.path()).unwrap().count(), 3);
        copy.destination = join_path(&writer.canonicalize(".").await.unwrap(), folder);
        let control = manager.begin("directory-conflict", 0).await.unwrap();
        assert!(matches!(
            copy_tree(&reader, &writer, &copy, false, &control, |_, _| {}).await,
            Err(SshError::RemoteFileExists(_))
        ));
        assert!(copied.join("nested/empty").is_dir());
    }

    /// 在同一 SFTP 通道粘贴目录和跨端并发粘贴文件，验证重名、保留原件和子目录检查。
    #[tokio::test]
    #[ignore = "requires MIRAIHUB_TEST_SFTP_SERVER pointing to an OpenSSH sftp-server executable"]
    async fn openssh_clipboard_paste() {
        let executable = std::env::var("MIRAIHUB_TEST_SFTP_SERVER").unwrap();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(first.path().join("folder.conf/child")).unwrap();
        std::fs::write(first.path().join("folder.conf/note.txt"), b"copied").unwrap();
        let (_a, source) = open_server(&executable, first.path()).await;
        let (_b, target) = open_server(&executable, second.path()).await;
        let root = source.canonicalize(".").await.unwrap();
        let folder = join_path(&root, "folder.conf");
        let mut copy = RemoteCopyRequest {
            source_session_id: "a".into(),
            target_session_id: "a".into(),
            task_id: "paste".into(),
            source: folder.clone(),
            destination: folder.clone(),
            auto_rename: true,
            overwrite: false,
            move_source: false,
            buffer_size_kb: 32,
        };
        let manager = TransferManager::new();
        let control = manager.begin("folder", 0).await.unwrap();
        assert_eq!(
            copy_tree(&source, &source, &copy, true, &control, |_, _| {})
                .await
                .unwrap(),
            format!("{folder}1")
        );
        assert!(first.path().join("folder.conf1/child").is_dir());
        assert_eq!(
            std::fs::read(first.path().join("folder.conf1/note.txt")).unwrap(),
            b"copied"
        );
        copy.destination = join_path(&folder, "child/folder.conf");
        assert!(matches!(
            copy_tree(&source, &source, &copy, true, &control, |_, _| {}).await,
            Err(SshError::InvalidInput(_))
        ));
        assert_eq!(
            std::fs::read_dir(first.path().join("folder.conf/child"))
                .unwrap()
                .count(),
            0
        );

        // 占用原名与第一个编号，两个同时发布的副本必须获得不同的最终名称。
        for name in ["note.txt", "note1.txt"] {
            std::fs::write(second.path().join(name), b"keep").unwrap();
        }
        let target_root = target.canonicalize(".").await.unwrap();
        copy.source = join_path(&folder, "note.txt");
        copy.destination = join_path(&target_root, "note.txt");
        copy.target_session_id = "b".into();
        let a = manager.begin("file-a", 0).await.unwrap();
        let b = manager.begin("file-b", 0).await.unwrap();
        let (a, b) = tokio::try_join!(
            copy_tree(&source, &target, &copy, false, &a, |_, _| {}),
            copy_tree(&source, &target, &copy, false, &b, |_, _| {}),
        )
        .unwrap();
        let mut names = [a, b];
        names.sort();
        assert_eq!(
            names,
            [
                join_path(&target_root, "note2.txt"),
                join_path(&target_root, "note3.txt")
            ]
        );
        assert_eq!(
            std::fs::read(second.path().join("note.txt")).unwrap(),
            b"keep"
        );
        assert_eq!(
            std::fs::read(second.path().join("note1.txt")).unwrap(),
            b"keep"
        );

        // 同端移动复用重名策略，移动成功后只保留新路径和已有同名文件。
        copy.target_session_id = "a".into();
        copy.move_source = true;
        copy.destination = join_path(&root, "folder.conf1/note.txt");
        let control = manager.begin("move", 0).await.unwrap();
        assert_eq!(
            move_path(&source, &copy, &control).await.unwrap(),
            join_path(&root, "folder.conf1/note1.txt")
        );
        assert!(!first.path().join("folder.conf/note.txt").exists());
        assert_eq!(
            std::fs::read(first.path().join("folder.conf1/note.txt")).unwrap(),
            b"copied"
        );
        assert_eq!(
            std::fs::read(first.path().join("folder.conf1/note1.txt")).unwrap(),
            b"copied"
        );
        assert_eq!(
            std::fs::read(second.path().join("note2.txt")).unwrap(),
            b"copied"
        );
        assert_eq!(
            std::fs::read(second.path().join("note3.txt")).unwrap(),
            b"copied"
        );
    }
}

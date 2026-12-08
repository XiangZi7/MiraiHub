use std::{path::Path, process::Stdio};

use russh_sftp::client::SftpSession;
use tokio::process::{Child, Command};

/// 在本地 OpenSSH 的标准输入输出上建立会话，无需访问网络或服务器账号。
pub(super) async fn open_server(executable: &str, root: &Path) -> (Child, SftpSession) {
    let mut process = Command::new(executable)
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let pipe = tokio::io::join(
        process.stdout.take().unwrap(),
        process.stdin.take().unwrap(),
    );
    (process, SftpSession::new(pipe).await.unwrap())
}

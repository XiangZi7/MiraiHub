//! 直接粘贴到本机对话用的临时授权。命令只引用请求头文件，不包含令牌或远端凭据。
use super::{expired, random_id, DatabaseManager, Grant, Service, SessionManager, Target};
use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::{io::Write, path::Path, time::Duration};
use subtle::ConstantTimeEq;
use tauri::{AppHandle, Manager, Runtime};
use tempfile::NamedTempFile;
use tokio::time::Instant;

const MINUTES: u64 = 60;
const LIFETIME: Duration = Duration::from_secs(MINUTES * 60);

#[derive(Serialize)]
pub(crate) struct Prompt {
    grant: Grant,
    address: String,
    command: String,
    shell: &'static str,
    minutes: u64,
}

/// 和可选的长期客户端配置分别认证。授权被删除或过期时，由 NamedTempFile 移除请求头。
pub(super) struct Ticket {
    header: NamedTempFile,
    token: String,
    expires: Instant,
}

fn unavailable() -> AppError {
    AppError::internal("无法创建本机临时授权，请检查缓存目录权限")
}

impl Ticket {
    /// 在当前用户的应用缓存目录排他创建。Unix 的文件权限默认为 0600。
    fn create(cache: &Path) -> AppResult<Self> {
        let mut directory = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            directory.mode(0o700);
        }
        directory
            .recursive(true)
            .create(cache)
            .map_err(|_| unavailable())?;
        let mut header = tempfile::Builder::new()
            .prefix(".mcp-")
            .rand_bytes(24)
            .tempfile_in(cache)
            .map_err(|_| unavailable())?;
        let token = random_id::<32>()?;
        writeln!(header, "Authorization: Bearer {token}").map_err(|_| unavailable())?;
        Ok(Self {
            header,
            token,
            expires: Instant::now() + LIFETIME,
        })
    }

    pub(super) fn expired(&self) -> bool {
        Instant::now() >= self.expires
    }

    pub(super) fn accepts(&self, token: &[u8]) -> bool {
        !self.expired() && bool::from(self.token.as_bytes().ct_eq(token))
    }
}

/// 命令仅插入本机生成的文件路径和端口。用户输入的主机名、目录、表名都留在展示文本里。
fn list_command(file: &Path, port: u16) -> AppResult<String> {
    let file = file
        .to_str()
        .filter(|s| !s.chars().any(char::is_control))
        .ok_or_else(unavailable)?;
    let list = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
    let flags = "-q -fsS --noproxy '*' --max-time 50";
    let post = format!("--header 'Content-Type: application/json' --data-binary '@-' 'http://127.0.0.1:{port}/mcp'");
    #[cfg(windows)]
    {
        // PowerShell 还把排版引号当作分隔符，拒绝构造有歧义的命令。
        if file.contains(['‘', '’', '‚', '‛']) {
            return Err(unavailable());
        }
        let file = file.replace('\'', "''");
        Ok(format!("& {{ $OutputEncoding = [Text.UTF8Encoding]::new($false); '{list}' | curl.exe {flags} --header '@{file}' {post} }}"))
    }
    #[cfg(not(windows))]
    {
        let file = file.replace('\'', "'\\''");
        Ok(format!(
            "printf '%s' '{list}' | curl {flags} --header '@{file}' {post}"
        ))
    }
}

/// 即使是默认端口也完整显示，IPv6 用方括号分隔主机和端口。
fn ssh_address(user: &str, host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("{user}@[{host}]:{port}")
    } else {
        format!("{user}@{host}:{port}")
    }
}

impl Service {
    /// 从在线会话解析实际地址。获取期间若撤销、断开或切库，不生成可用的提示词。
    pub(super) async fn prompt<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        label: &str,
        id: &str,
        cache: &Path,
    ) -> AppResult<Prompt> {
        let grant = self.0.lock().await.check_access(label, id)?.grant.clone();
        let address = match &grant.target {
            Target::Ssh { session_id, .. } => {
                let session = app
                    .state::<SessionManager>()
                    .get(session_id)
                    .await
                    .map_err(|_| expired())?;
                let config = session.config();
                ssh_address(&config.username, &config.host, config.port)
            }
            Target::Database { session_id, .. } => {
                app.state::<DatabaseManager>()
                    .describe_session(session_id)
                    .await
                    .map_err(|_| expired())?
                    .endpoint
            }
        };
        if grant.target.revision(app).await != Some(grant.revision) {
            return Err(expired());
        }
        let mut registry = self.0.lock().await;
        let port = registry.listener.as_ref().ok_or_else(expired)?.port;
        let entry = registry
            .entries
            .iter_mut()
            .find(|e| e.grant.id == id)
            .ok_or_else(expired)?;
        // 同一份授权反复复制只保留一个请求头，避免临时文件累积。
        if entry
            .ticket
            .as_ref()
            .is_none_or(|t| t.expired() || !t.header.path().is_file())
        {
            entry.ticket = Some(Ticket::create(cache)?);
        }
        let ticket = entry.ticket.as_mut().ok_or_else(expired)?;
        let command = list_command(ticket.header.path(), port)?;
        ticket.expires = Instant::now() + LIFETIME;
        Ok(Prompt {
            grant: entry.grant.clone(),
            address,
            command,
            shell: if cfg!(windows) { "powershell" } else { "sh" },
            minutes: MINUTES,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_keep_the_port_and_bracket_ipv6() {
        assert_eq!(
            ssh_address("ops", "server.example", 22),
            "ops@server.example:22"
        );
        assert_eq!(
            ssh_address("alice", "2001:db8::1", 2200),
            "alice@[2001:db8::1]:2200"
        );
        assert_eq!(ssh_address("alice", "[::1]", 22), "alice@[::1]:22");
    }

    #[test]
    fn ticket_expires_even_before_sweep_and_does_not_print_auth() {
        let folder = tempfile::tempdir().unwrap();
        let mut ticket = Ticket::create(folder.path()).unwrap();
        let path = ticket.header.path().to_owned();
        let cmd = list_command(&path, 12345).unwrap();
        assert!(cmd.contains("http://127.0.0.1:12345/mcp") && cmd.contains("tools/list"));
        assert!(!cmd.contains(&ticket.token) && !cmd.contains("Bearer"));
        assert!(ticket.accepts(ticket.token.as_bytes()));
        ticket.expires = Instant::now();
        assert!(!ticket.accepts(ticket.token.as_bytes()));
        drop(ticket);
        assert!(!path.exists());
    }
}

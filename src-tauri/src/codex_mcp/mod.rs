//! Codex 入站服务。每个令牌只对应一个已验证的目录或表，不复用内置 Agent 的执行权限。
mod files;
mod http;
mod prompt;
mod protocol;
#[cfg(test)]
mod tests;

use crate::{
    db::{self, DatabaseManager},
    error::{AppError, AppResult},
    ssh::SessionManager,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};
use tokio::{
    net::TcpListener,
    sync::{oneshot, Mutex},
};

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Permissions {
    read: bool,
    create: bool,
    update: bool,
    delete: bool,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Target {
    Ssh {
        session_id: String,
        root: String,
    },
    Database {
        session_id: String,
        database: String,
        schema: String,
        table: String,
    },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Grant {
    id: String,
    target: Target,
    permissions: Permissions,
    #[serde(skip)]
    revision: u64,
}

/// 对外列出授权时不会序列化令牌。切换活动数据库也会改变 revision。
struct Entry {
    grant: Grant,
    token: String,
    ticket: Option<prompt::Ticket>,
}

struct Listener {
    port: u16,
    // 最后一项授权撤销时丢弃发送端，通知后台任务释放监听端口。
    _stop: oneshot::Sender<()>,
}

#[derive(Default)]
struct Registry {
    entries: Vec<Entry>,
    listener: Option<Listener>,
    generation: u64,
}

#[derive(Default)]
pub(crate) struct Service(Mutex<Registry>);

fn expired() -> AppError {
    AppError::invalid_input("MCP 授权已失效，请重新选择目标")
}

impl Target {
    /// 标签菜单只能管理当前 SSH 会话的全路径授权。
    fn machine(&self) -> bool {
        matches!(self, Self::Ssh { root, .. } if root == "/")
    }

    /// 每个请求复核会话。即使切回同名数据库也不能沿用之前的授权。
    async fn revision<R: Runtime>(&self, app: &AppHandle<R>) -> Option<u64> {
        match self {
            Self::Ssh { session_id, .. } => {
                let session = app.state::<SessionManager>().get(session_id).await.ok()?;
                (!session.is_closed().await).then_some(0)
            }
            Self::Database {
                session_id,
                database,
                ..
            } => {
                app.state::<DatabaseManager>()
                    .codex_revision(session_id, database)
                    .await
            }
        }
    }

    /// 外部工具参数中没有选择会话、表或目录的字段。
    async fn validate<R: Runtime>(&mut self, app: &AppHandle<R>, p: Permissions) -> AppResult<u64> {
        if !(p.read || p.create || p.update || p.delete) {
            return Err(AppError::invalid_input("请至少选择一项 MCP 权限"));
        }
        let revision = self.revision(app).await.ok_or_else(expired)?;
        match self {
            Self::Ssh { session_id, root } => {
                if root != "/" {
                    *root = root.trim_end_matches('/').to_owned();
                }
                files::validate(&app.state::<SessionManager>(), session_id, root).await?;
            }
            Self::Database {
                session_id,
                database,
                schema,
                table,
            } => {
                db::codex::validate(
                    &app.state::<DatabaseManager>(),
                    session_id,
                    database,
                    schema,
                    table,
                    p.create || p.update || p.delete,
                    p.update || p.delete,
                )
                .await?;
            }
        }
        if self.revision(app).await != Some(revision) {
            return Err(expired());
        }
        Ok(revision)
    }
}

/// 由系统随机源分别生成可展示的标识和不可公开的访问令牌。
fn random_id<const N: usize>() -> AppResult<String> {
    let mut bytes = [0; N];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| AppError::internal("无法生成 MCP 访问令牌"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

impl Registry {
    /// 右键入口不会拿到单独授权的目录或数据库令牌。
    fn check_access(&self, label: &str, id: &str) -> AppResult<&Entry> {
        self.entries
            .iter()
            .find(|e| {
                e.grant.id == id
                    && (label == "settings" || (label == "main" && e.grant.target.machine()))
            })
            .ok_or_else(expired)
    }

    fn remove(&mut self, id: &str) {
        self.generation += 1;
        self.entries.retain(|entry| entry.grant.id != id);
        if self.entries.is_empty() {
            self.listener = None;
        }
    }

    /// 只在用户主动复制时生成配置，不把地址、密码或令牌写进本机日志和普通设置。
    fn config(&self, id: &str) -> AppResult<String> {
        let entry = self
            .entries
            .iter()
            .find(|e| e.grant.id == id)
            .ok_or_else(expired)?;
        let port = self.listener.as_ref().ok_or_else(expired)?.port;
        let token = &entry.token;
        Ok(format!("[mcp_servers.{id}]\nurl = \"http://127.0.0.1:{port}/mcp\"\nhttp_headers = {{ Authorization = \"Bearer {token}\" }}\n"))
    }

    fn authenticate(&self, token: &[u8]) -> Option<&Entry> {
        self.entries.iter().find(|entry| {
            bool::from(entry.token.as_bytes().ct_eq(token))
                || entry.ticket.as_ref().is_some_and(|t| t.accepts(token))
        })
    }
}

impl Service {
    pub(crate) async fn stop(&self) {
        let mut registry = self.0.lock().await;
        registry.generation += 1;
        registry.entries.clear();
        registry.listener = None;
    }

    /// 不持锁执行目标验证。期间如已停用或撤销，迟到的结果不得重新打开监听。
    async fn grant<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        mut target: Target,
        permissions: Permissions,
        expected_id: Option<&str>,
    ) -> AppResult<Grant> {
        let generation = self.0.lock().await.generation;
        let revision = target.validate(app, permissions).await?;
        let mut registry = self.0.lock().await;
        if generation != registry.generation {
            return Err(expired());
        }
        if let Some(existing) = registry
            .entries
            .iter_mut()
            .find(|e| e.grant.target == target)
        {
            if existing.grant.revision == revision {
                // 两个窗口可能同时编辑。新建操作不覆盖已有授权，旧编辑器也不能更新重建的目标。
                if expected_id != Some(existing.grant.id.as_str()) {
                    return Err(expired());
                }
                // 旧对话不能通过修改权限获得新能力，需重新复制本机提示词。
                existing.ticket = None;
                existing.grant.permissions = permissions;
                return Ok(existing.grant.clone());
            }
            let old = existing.grant.id.clone();
            registry.remove(&old);
        }
        if expected_id.is_some() {
            return Err(expired());
        }
        // 公开标识和配置中的服务名共用同一来源，提示词可以精确选择目标而无需令牌。
        let kind = match target {
            Target::Ssh { .. } => "ssh",
            Target::Database { .. } => "db",
        };
        let grant = Grant {
            id: format!("miraihub_{kind}_{}", random_id::<9>()?),
            target,
            permissions,
            revision,
        };
        let token = random_id::<32>()?;
        if registry.listener.is_none() {
            let failed = |_| AppError::network("无法启动本机 MCP 服务");
            let socket = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
                .await
                .map_err(failed)?;
            let port = socket.local_addr().map_err(failed)?.port();
            let (stop, closed) = oneshot::channel();
            registry.listener = Some(Listener { port, _stop: stop });
            tokio::spawn(http::serve(app.clone(), socket, port, closed));
        }
        registry.entries.push(Entry {
            grant: grant.clone(),
            token,
            ticket: None,
        });
        Ok(grant)
    }

    /// 仅在已开启时清理断开的目标，不因设置面板关闭而一直保留无效监听。
    async fn prune<R: Runtime>(&self, app: &AppHandle<R>) {
        let entries: Vec<_> = {
            let mut registry = self.0.lock().await;
            for entry in &mut registry.entries {
                if entry.ticket.as_ref().is_some_and(prompt::Ticket::expired) {
                    entry.ticket = None;
                }
            }
            registry.entries.iter().map(|e| e.grant.clone()).collect()
        };
        for grant in entries {
            if grant.target.revision(app).await != Some(grant.revision) {
                self.0.lock().await.remove(&grant.id);
            }
        }
    }

    /// 入站请求读取完毕后重新校验令牌和当下权限，不信任客户端发现工具时的快照。
    async fn authorize<R: Runtime>(&self, app: &AppHandle<R>, token: &[u8]) -> Option<Grant> {
        let (target, revision) = {
            let registry = self.0.lock().await;
            let entry = registry.authenticate(token)?;
            (entry.grant.target.clone(), entry.grant.revision)
        };
        if target.revision(app).await != Some(revision) {
            return None;
        }
        self.0
            .lock()
            .await
            .authenticate(token)
            .map(|entry| entry.grant.clone())
    }
}

/// 仅主窗口的 SSH 快捷入口与设置窗口可管理授权，其余窗口无管理权限。
fn management(window: &WebviewWindow, allow_main: bool) -> AppResult<&AppHandle> {
    if window.label() != "settings" && !(allow_main && window.label() == "main") {
        return Err(AppError::invalid_input("请在设置窗口管理 Codex MCP"));
    }
    Ok(window.app_handle())
}

#[derive(Serialize)]
pub(crate) struct Status {
    ssh: Vec<crate::ssh::models::SessionInfo>,
    databases: Vec<db::models::DatabaseSession>,
    grants: Vec<Grant>,
}

#[tauri::command]
pub(crate) async fn codex_mcp_status(window: WebviewWindow) -> AppResult<Status> {
    let app = management(&window, true)?;
    let main = window.label() == "main";
    let service = app.state::<Service>();
    service.prune(app).await;
    let grants = service
        .0
        .lock()
        .await
        .entries
        .iter()
        .filter(|entry| !main || matches!(entry.grant.target, Target::Ssh { .. }))
        .map(|e| e.grant.clone())
        .collect();
    if main {
        return Ok(Status {
            ssh: vec![],
            databases: vec![],
            grants,
        });
    }
    Ok(Status {
        ssh: app.state::<SessionManager>().list().await,
        databases: app.state::<DatabaseManager>().codex_sessions().await,
        grants,
    })
}

#[tauri::command]
pub(crate) async fn codex_mcp_tables(
    window: WebviewWindow,
    session_id: String,
    database: String,
) -> AppResult<Vec<db::codex::Table>> {
    let app = management(&window, false)?;
    db::codex::tables(&app.state::<DatabaseManager>(), &session_id, &database).await
}

#[tauri::command]
pub(crate) async fn codex_mcp_grant(
    window: WebviewWindow,
    target: Target,
    permissions: Permissions,
    expected_id: Option<String>,
) -> AppResult<Grant> {
    let app = management(&window, target.machine())?;
    app.state::<Service>()
        .grant(app, target, permissions, expected_id.as_deref())
        .await
}

#[tauri::command]
pub(crate) async fn codex_mcp_prompt(
    window: WebviewWindow,
    id: String,
) -> AppResult<prompt::Prompt> {
    let app = management(&window, true)?;
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|_| AppError::internal("无法创建本机临时授权，请检查缓存目录权限"))?
        .join("mcp");
    app.state::<Service>()
        .prompt(app, window.label(), &id, &cache)
        .await
}

#[tauri::command]
pub(crate) async fn codex_mcp_config(window: WebviewWindow, id: String) -> AppResult<String> {
    let app = management(&window, true)?;
    let service = app.state::<Service>();
    service.prune(app).await;
    let registry = service.0.lock().await;
    registry.check_access(window.label(), &id)?;
    registry.config(&id)
}

#[tauri::command]
pub(crate) async fn codex_mcp_revoke(window: WebviewWindow, id: String) -> AppResult<()> {
    let app = management(&window, true)?;
    let service = app.state::<Service>();
    let mut registry = service.0.lock().await;
    registry.check_access(window.label(), &id)?;
    registry.remove(&id);
    Ok(())
}

#[tauri::command]
pub(crate) async fn codex_mcp_stop(window: WebviewWindow) -> AppResult<()> {
    management(&window, false)?.state::<Service>().stop().await;
    Ok(())
}

//! 无状态 MCP。发现和执行使用同一份白名单，任何工具均不能改变授权目标。
use super::{db, files, DatabaseManager, Grant, SessionManager, Target};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Runtime};

pub(super) const VERSIONS: [&str; 3] = ["2025-11-25", "2025-06-18", "2025-03-26"];

impl Grant {
    pub(super) fn allowed(&self) -> impl Iterator<Item = &'static str> {
        let p = self.permissions;
        let ssh = matches!(self.target, Target::Ssh { .. });
        [
            ("ssh_list", ssh && p.read),
            ("ssh_read", ssh && p.read),
            ("ssh_create", ssh && p.create),
            ("ssh_update", ssh && p.update),
            ("ssh_delete", ssh && p.delete),
            ("db_read", !ssh && p.read),
            ("db_create", !ssh && p.create),
            ("db_update", !ssh && p.update),
            ("db_delete", !ssh && p.delete),
        ]
        .into_iter()
        .filter_map(|(name, allow)| allow.then_some(name))
    }

    /// 目标信息只作展示，工具调用时只使用本机保存的目标，忽略模型对权限的声明。
    fn scope(&self) -> String {
        match &self.target {
            Target::Ssh { root, .. } => format!("SSH directory {root:?}"),
            Target::Database {
                database,
                schema,
                table,
                ..
            } => format!("database {database:?}, schema {schema:?}, table {table:?}"),
        }
    }

    pub(super) fn definition(&self, name: &str) -> Value {
        let path_hint = if self.target.machine() {
            "Absolute SSH path or path relative to /. Excludes /proc, /dev, /sys, links and parent segments."
        } else {
            "Relative path within the granted directory. No links or parent segments."
        };
        let path = json!({"type":"string","description":path_hint});
        let content = json!({"type":"string","description":"Complete UTF-8 text, up to 256 KiB."});
        let values = json!({"type":"object","description":"Column names mapped to scalar values or null.","minProperties":1});
        let key = json!({"type":"object","description":"All primary key columns with non-null values.","minProperties":1});
        let (desc, fields, required) = match name {
            "ssh_list" => ("List directory entries. Omit path for the root.", json!({"path":path}), json!([])),
            "ssh_read" => ("Read one UTF-8 text file.",json!({"path":path}),json!(["path"])),
            "ssh_create" => ("Create one new text file without overwriting.",json!({"path":path,"content":content}),json!(["path","content"])),
            "ssh_update" => ("Replace the contents of an existing text file.",json!({"path":path,"content":content}),json!(["path","content"])),
            "ssh_delete" => ("Delete one existing text file.",json!({"path":path}),json!(["path"])),
            "db_read" => ("Read a page with column names and primary keys. Filter uses equality, combined with AND.",json!({
                "filter":{"type":"object","description":"Column names mapped to scalar values or null."},
                "limit":{"type":"integer","minimum":1,"maximum":100,"default":20},
                "offset":{"type":"integer","minimum":0,"default":0}
            }),json!([])),
            "db_create" => ("Insert one row.",json!({"values":values}),json!(["values"])),
            "db_update" => ("Update one row by full primary key.",json!({"key":key,"values":values}),json!(["key","values"])),
            "db_delete" => ("Delete one row by full primary key.",json!({"key":key}),json!(["key"])),
            _ => unreachable!("only whitelisted tool names have definitions"),
        };
        json!({
            "name":name,
            "description":format!("{} Target: {}.",desc,self.scope()),
            "inputSchema":{"type":"object","properties":fields,"required":required,"additionalProperties":false},
            "annotations":{"readOnlyHint":matches!(name,"ssh_list"|"ssh_read"|"db_read"),
                "destructiveHint":matches!(name,"ssh_update"|"ssh_delete"|"db_update"|"db_delete")}
        })
    }

    async fn call<R: Runtime>(&self, app: &AppHandle<R>, params: &Value) -> Value {
        let tool = params["name"].as_str().unwrap_or_default();
        let failure =
            |message: &str| json!({"isError":true,"content":[{"type":"text","text":message}]});
        if !self.allowed().any(|name| name == tool) {
            return failure("Tool is not permitted for this grant.");
        }
        let args = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        if !args.is_object() {
            return failure("Expected an arguments object.");
        }
        let result = match &self.target {
            Target::Ssh { session_id, root } => {
                files::call(&app.state::<SessionManager>(), session_id, root, tool, args).await
            }
            Target::Database {
                session_id,
                database,
                schema,
                table,
            } => {
                db::codex::call(
                    &app.state::<DatabaseManager>(),
                    (session_id, self.revision),
                    database,
                    schema,
                    table,
                    tool,
                    args,
                )
                .await
            }
        };
        match result {
            Ok(value) => json!({"content":[{"type":"text","text":value.to_string()}]}),
            Err(e) => failure(&e.message),
        }
    }
}

pub(super) fn error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

/// 通知不执行工具。只接受单条请求，不将批量输入拆成多次写入。
pub(super) async fn dispatch<R: Runtime>(
    app: &AppHandle<R>,
    grant: &Grant,
    message: Value,
) -> Option<Value> {
    let id = &message["id"];
    let method = message["method"].as_str().unwrap_or_default();
    if message["jsonrpc"] != "2.0" || method.is_empty() {
        return Some(error(&Value::Null, -32600, "Invalid request"));
    }
    if message.get("id").is_none() && method.starts_with("notifications/") {
        return None;
    }
    if !(id.is_string() || id.is_i64() || id.is_u64()) {
        return Some(error(&Value::Null, -32600, "Invalid request id"));
    }
    let params = &message["params"];
    let result = match method {
        "initialize" => {
            let requested = params["protocolVersion"].as_str().unwrap_or_default();
            let version = if VERSIONS.contains(&requested) {
                requested
            } else {
                VERSIONS[0]
            };
            json!({
                "protocolVersion":version,
                "capabilities":{"tools":{}},
                "serverInfo":{"name":"miraihub","version":env!("CARGO_PKG_VERSION")}
            })
        }
        "ping" => json!({}),
        "tools/list" => {
            json!({"tools":grant.allowed().map(|name| grant.definition(name)).collect::<Vec<_>>()})
        }
        "tools/call" if params["name"].is_string() => grant.call(app, params).await,
        "tools/call" => return Some(error(id, -32602, "Missing tool name")),
        _ => return Some(error(id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

//! SSH and RDP connection configuration import/export.
//!
//! File parsing and private-key material stay in Rust. The WebView only receives
//! connection metadata during preview and current-format connection records after
//! the user confirms the import.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::WebviewWindow;

use crate::{
    backup,
    error::{AppError, AppResult},
    rdp,
};

use super::{keys, tunnels::main_window};

const MAX_CONNECTIONS: usize = 5_000;
const MAX_GROUPS: usize = 1_000;
const MAX_FIELD: usize = 8_192;
const EMBEDDED_KEY: &str = "privateKeyContents";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigPreviewItem {
    id: String,
    kind: String,
    name: String,
    host: String,
    port: u16,
    username: String,
    group: String,
    auth_type: String,
    has_credentials: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigPreview {
    source_format: String,
    includes_credentials: bool,
    includes_startup_commands: bool,
    connections: Vec<SshConfigPreviewItem>,
    warnings: Vec<String>,
}

struct NormalizedArchive {
    payload: Value,
    source_format: String,
    includes_credentials: bool,
    includes_startup_commands: bool,
    warnings: Vec<String>,
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::invalid_input(message.into())
}

fn object<'a>(value: &'a Value, name: &str) -> AppResult<&'a Map<String, Value>> {
    value
        .as_object()
        .ok_or_else(|| invalid(format!("{name} 不是有效对象")))
}

fn text(value: Option<&Value>, name: &str, required: bool) -> AppResult<String> {
    let value = value.and_then(Value::as_str).unwrap_or_default();
    if value.len() > MAX_FIELD || value.contains('\0') || (required && value.trim().is_empty()) {
        return Err(invalid(format!("{name} 无效或过长")));
    }
    Ok(value.to_owned())
}

fn port(value: Option<&Value>) -> AppResult<u16> {
    let parsed = match value {
        Some(Value::Number(number)) => number.as_u64(),
        Some(Value::String(value)) => value.parse::<u64>().ok(),
        _ => None,
    };
    parsed
        .and_then(|value| u16::try_from(value).ok())
        .filter(|value| *value > 0)
        .ok_or_else(|| invalid("连接端口无效"))
}

fn integer_text(value: Option<&Value>, default: u64, min: u64, max: u64) -> u64 {
    let parsed = match value {
        Some(Value::Number(number)) => number.as_u64(),
        Some(Value::String(value)) => value.parse::<u64>().ok(),
        _ => None,
    };
    parsed
        .filter(|value| (*value >= min) && (*value <= max))
        .unwrap_or(default)
}

/// 旧版 `proxy` 对象的解析结果。
enum LegacyProxy {
    /// 没配或 type 为 none
    None,
    /// 类型不认识，调用方据此给出"已忽略"警告
    Unsupported,
    /// 可直接写进 `settings.proxy` 的对象
    Config(Value),
}

/// 旧版代理形如 `{ type, host, port, username, password }`，
/// 和当前 `SshProxyConfig` 只差一个字段名（type → kind）。
fn legacy_proxy(value: Option<&Value>) -> AppResult<LegacyProxy> {
    let Some(proxy) = value.and_then(Value::as_object) else {
        return Ok(LegacyProxy::None);
    };
    let kind = match proxy.get("type").and_then(Value::as_str) {
        None | Some("none") | Some("") => return Ok(LegacyProxy::None),
        Some("socks5") => "socks5",
        Some("http") => "http",
        Some(_) => return Ok(LegacyProxy::Unsupported),
    };
    let host = text(proxy.get("host"), "代理地址", false)?;
    // 旧版允许选了类型却没填地址；这种配置连不上任何东西，按直连导入更省事。
    if host.trim().is_empty() {
        return Ok(LegacyProxy::None);
    }
    let port = port(proxy.get("port")).map_err(|_| invalid("代理端口无效"))?;
    Ok(LegacyProxy::Config(json!({
        "kind": kind,
        "host": host,
        "port": port,
        "username": text(proxy.get("username"), "代理用户名", false)?,
        "password": text(proxy.get("password"), "代理密码", false)?,
    })))
}

fn timestamp(value: Option<&Value>) -> i64 {
    value
        .and_then(Value::as_str)
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.timestamp_millis())
        .unwrap_or_else(|| Utc::now().timestamp_millis())
}

/// 内嵌私钥沿用密钥文件的上限，避免已成功写出的备份无法预览。
fn key_text(value: Option<&Value>) -> AppResult<&str> {
    let contents = value.and_then(Value::as_str).unwrap_or_default();
    if contents.len() > keys::MAX_PRIVATE_KEY_BYTES || contents.contains('\0') {
        return Err(invalid("备份中的私钥无效或过大"));
    }
    Ok(contents)
}

/// 预览只返回登录凭据是否存在，代理密码和私钥口令不能替代登录密码或密钥。
fn connection_meta(value: &Value) -> AppResult<SshConfigPreviewItem> {
    let connection = object(value, "服务器配置")?;
    let kind = text(connection.get("kind"), "连接类型", true)?;
    let settings = object(&value["settings"], "连接设置")?;
    let (auth_type, has_credentials) = match kind.as_str() {
        "rdp" => (
            "password".to_owned(),
            !text(settings.get("password"), "远程桌面密码", false)?.is_empty(),
        ),
        "ssh" => {
            let auth = object(&value["settings"]["auth"], "SSH 认证")?;
            let auth_type = text(auth.get("type"), "认证方式", true)?;
            let has_credentials = match auth_type.as_str() {
                "password" => !text(auth.get("password"), "密码", false)?.is_empty(),
                "privateKey" => {
                    text(auth.get("passphrase"), "私钥口令", false)?;
                    let path = text(auth.get("path"), "私钥路径", false)?;
                    !key_text(auth.get(EMBEDDED_KEY))?.is_empty() || !path.is_empty()
                }
                "agent" => false,
                _ => return Err(invalid("SSH 认证方式不受支持")),
            };
            (auth_type, has_credentials)
        }
        _ => return Err(invalid("仅支持 SSH / RDP 配置")),
    };

    Ok(SshConfigPreviewItem {
        id: text(connection.get("id"), "连接 ID", true)?,
        kind,
        name: text(connection.get("name"), "连接名称", true)?,
        host: text(connection.get("host"), "主机", true)?,
        port: port(connection.get("port"))?,
        username: text(connection.get("username"), "用户名", true)?,
        group: text(connection.get("group"), "分组", false)?,
        auth_type,
        has_credentials,
    })
}

/// 从专用或通用备份中提取服务器连接及其共享的分组。
fn normalize_current(payload: Value) -> AppResult<NormalizedArchive> {
    backup::valid_payload(&payload)?;
    let root = object(&payload, "连接备份")?;
    let source = root
        .get("connections")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("连接列表无效"))?;
    if source.len() > MAX_CONNECTIONS {
        return Err(invalid("服务器配置数量过多"));
    }

    let mut connections = Vec::new();
    let mut ids = HashSet::new();
    for value in source {
        let Some(connection) = value.as_object() else {
            return Err(invalid("备份中存在无效连接"));
        };
        if !matches!(
            connection.get("kind").and_then(Value::as_str),
            Some("ssh" | "rdp")
        ) {
            continue;
        }
        let meta = connection_meta(value)?;
        if !ids.insert(meta.id) {
            return Err(invalid("备份中存在重复连接 ID"));
        }
        connections.push(value.clone());
    }

    let groups = root
        .get("groups")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("分组列表无效"))?
        .iter()
        .filter(|value| value.get("kind").and_then(Value::as_str) == Some("ssh"))
        .cloned()
        .collect::<Vec<_>>();
    if groups.len() > MAX_GROUPS {
        return Err(invalid("服务器分组数量过多"));
    }
    let tags = root
        .get("tags")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("标签列表无效"))?
        .clone();
    let created_at = root
        .get("createdAt")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| Utc::now().timestamp_millis());
    let includes_credentials = root
        .get("includesCredentials")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let includes_startup_commands = connections.iter().any(|value| {
        value
            .pointer("/settings/startupCommand")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty())
    });

    Ok(NormalizedArchive {
        payload: json!({
            "format": "miraihub-connections",
            "version": 1,
            "createdAt": created_at,
            "includesCredentials": includes_credentials,
            "connections": connections,
            "groups": groups,
            "tags": tags,
        }),
        source_format: "MiraiHub".into(),
        includes_credentials,
        includes_startup_commands,
        warnings: Vec::new(),
    })
}

/// 将旧版 SSH 备份的认证、分组及启动命令转换成当前格式。
fn normalize_legacy(payload: Value) -> AppResult<NormalizedArchive> {
    let root = object(&payload, "旧版 SSH 备份")?;
    if root.get("type").and_then(Value::as_str) != Some("YxcrHub.ssh-configs")
        || root.get("version").and_then(Value::as_u64) != Some(1)
    {
        return Err(invalid("不是受支持的 SSH / RDP 配置备份"));
    }
    let source_groups = root
        .get("groups")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("旧版 SSH 分组无效"))?;
    if source_groups.len() > MAX_GROUPS {
        return Err(invalid("SSH 分组数量过多"));
    }
    let created_at = timestamp(root.get("exportedAt"));
    let mut group_names = HashMap::new();
    let mut groups = Vec::new();
    for value in source_groups {
        let group = object(value, "旧版 SSH 分组")?;
        let id = text(group.get("id"), "分组 ID", true)?;
        let name = text(group.get("name"), "分组名称", true)?;
        group_names.insert(id.clone(), name.clone());
        groups.push(json!({ "id": id, "name": name, "kind": "ssh", "createdAt": created_at }));
    }

    let source = root
        .get("configs")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("旧版 SSH 配置列表无效"))?;
    if source.len() > MAX_CONNECTIONS {
        return Err(invalid("SSH 配置数量过多"));
    }

    let mut connections = Vec::new();
    let mut ids = HashSet::new();
    let mut tags = Vec::new();
    let mut known_tags = HashSet::new();
    let mut ignored_local = 0usize;
    let mut unsupported = false;
    let mut includes_credentials = false;
    let mut includes_startup_commands = false;

    for (index, value) in source.iter().enumerate() {
        let config = object(value, "旧版 SSH 配置")?;
        if config.get("kind").and_then(Value::as_str) == Some("local") {
            ignored_local += 1;
            continue;
        }
        let id = text(config.get("id"), "连接 ID", true)?;
        if !ids.insert(id.clone()) {
            return Err(invalid("旧版备份中存在重复连接 ID"));
        }
        let name = text(config.get("name"), "连接名称", true)?;
        let host = text(config.get("host"), "主机", true)?;
        let ssh_port = port(config.get("port"))?;
        let username = text(config.get("username"), "用户名", true)?;
        let group_id = text(config.get("groupId"), "分组 ID", false)?;
        let group = group_names.get(&group_id).cloned().unwrap_or_default();
        let description = text(config.get("note"), "备注", false)?;
        let environment = text(config.get("env"), "环境标签", false)?;
        let color = match config.get("colorTag").and_then(Value::as_str) {
            Some("red" | "orange" | "amber" | "green" | "cyan" | "blue" | "violet" | "gray") => {
                config.get("colorTag").and_then(Value::as_str).unwrap()
            }
            _ => "green",
        };
        let connection_tags = if environment.is_empty() {
            Vec::<String>::new()
        } else {
            if known_tags.insert(environment.to_lowercase()) {
                tags.push(json!({ "name": environment, "color": color, "createdAt": created_at + index as i64 }));
            }
            vec![environment]
        };
        let auth_type = text(config.get("authType"), "认证方式", true)?;
        let password = text(config.get("password"), "密码", false)?;
        let private_key = key_text(config.get("privateKey"))?;
        let passphrase = text(config.get("passphrase"), "私钥口令", false)?;
        let auth = match auth_type.as_str() {
            "password" => {
                includes_credentials |= !password.is_empty();
                json!({ "type": "password", "password": password })
            }
            "privateKey" => {
                includes_credentials |= !private_key.is_empty() || !passphrase.is_empty();
                if private_key.contains("PRIVATE KEY") {
                    let mut auth =
                        json!({ "type": "privateKey", "path": "", "passphrase": passphrase });
                    auth[EMBEDDED_KEY] = Value::String(private_key.to_owned());
                    auth
                } else {
                    json!({ "type": "privateKey", "path": private_key, "passphrase": passphrase })
                }
            }
            "agent" => json!({ "type": "agent" }),
            _ => return Err(invalid("旧版 SSH 认证方式不受支持")),
        };
        let advanced = config.get("advanced").and_then(Value::as_object);
        let timeout_secs =
            integer_text(advanced.and_then(|value| value.get("timeout")), 30, 1, 300);
        let keepalive_secs = integer_text(
            advanced.and_then(|value| value.get("keepalive")),
            30,
            0,
            3_600,
        );
        let init_command = text(
            advanced.and_then(|value| value.get("initCommand")),
            "初始命令",
            false,
        )?;
        let startup_script = text(
            advanced.and_then(|value| value.get("startupScript")),
            "启动脚本",
            false,
        )?;
        let startup_command = match (init_command.is_empty(), startup_script.is_empty()) {
            (true, true) => String::new(),
            (false, true) => init_command,
            (true, false) => startup_script,
            (false, false) => format!("{init_command}\n{startup_script}"),
        };
        includes_startup_commands |= !startup_command.is_empty();
        unsupported |= config
            .get("tunnels")
            .and_then(Value::as_array)
            .is_some_and(|value| !value.is_empty())
            || config
                .get("envVars")
                .and_then(Value::as_array)
                .is_some_and(|value| !value.is_empty());
        // 旧版代理对象和现在的模型字段一一对应，直接搬过来；
        // 只有类型不认识（比如 socks4）才算不支持。
        let proxy = match legacy_proxy(config.get("proxy"))? {
            LegacyProxy::None => Value::Null,
            LegacyProxy::Unsupported => {
                unsupported = true;
                Value::Null
            }
            LegacyProxy::Config(value) => {
                includes_credentials |= value
                    .get("password")
                    .and_then(Value::as_str)
                    .is_some_and(|password| !password.is_empty());
                value
            }
        };

        let mut settings = json!({
            "auth": auth,
            "timeoutSecs": timeout_secs,
            "keepaliveSecs": keepalive_secs,
            "terminalType": "xterm-256color",
            "startupCommand": startup_command,
        });
        if !proxy.is_null() {
            settings["proxy"] = proxy;
        }

        connections.push(json!({
            "id": id,
            "name": name,
            "kind": "ssh",
            "host": host,
            "port": ssh_port,
            "username": username,
            "group": group,
            "description": description,
            "tags": connection_tags,
            "tagColor": color,
            "createdAt": created_at + index as i64,
            "lastUsedAt": 0,
            "settings": settings
        }));
    }

    let referenced_groups = connections
        .iter()
        .filter_map(|value| value.get("group").and_then(Value::as_str))
        .collect::<HashSet<_>>();
    groups.retain(|value| {
        value
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(|name| referenced_groups.contains(name))
    });
    let mut warnings = Vec::new();
    if ignored_local > 0 {
        warnings.push(format!(
            "已忽略 {ignored_local} 条本地终端配置；这里只导入 SSH。"
        ));
    }
    if unsupported {
        warnings.push("旧版隧道、环境变量和不支持的代理类型已安全忽略。".into());
    }

    Ok(NormalizedArchive {
        payload: json!({
            "format": "miraihub-connections",
            "version": 1,
            "createdAt": created_at,
            "includesCredentials": includes_credentials,
            "connections": connections,
            "groups": groups,
            "tags": tags,
        }),
        source_format: "YxcrHub 旧版".into(),
        includes_credentials,
        includes_startup_commands,
        warnings,
    })
}

fn normalize(payload: Value) -> AppResult<NormalizedArchive> {
    if payload.get("format").and_then(Value::as_str) == Some("miraihub-connections") {
        normalize_current(payload)
    } else {
        normalize_legacy(payload)
    }
}

/// 只处理 SSH 认证和命令，RDP 的设备密文由导入、导出各自转换。
fn redact_ssh(connection: &mut Value, credentials: bool, startup_commands: bool) {
    let Some(settings) = connection
        .get_mut("settings")
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    if !startup_commands {
        settings.insert("startupCommand".into(), Value::String(String::new()));
    }
    // 代理密码和登录凭据一起剥离，"不含凭据"的导出不能把它漏出去。
    if !credentials {
        if let Some(proxy) = settings.get_mut("proxy").and_then(Value::as_object_mut) {
            proxy.insert("password".into(), Value::String(String::new()));
        }
    }
    let Some(auth) = settings.get_mut("auth").and_then(Value::as_object_mut) else {
        return;
    };
    auth.remove(EMBEDDED_KEY);
    if credentials {
        return;
    }
    if auth.get("type").and_then(Value::as_str) == Some("password") {
        auth.insert("password".into(), Value::String(String::new()));
    } else if auth.get("type").and_then(Value::as_str) == Some("privateKey") {
        auth.insert("path".into(), Value::String(String::new()));
        auth.insert("passphrase".into(), Value::String(String::new()));
    }
}

/// RDP 备份不能直接复用其他设备上的密文，确认导入后才为当前系统用户重新加密。
fn restore_rdp(connection: &mut Value, credentials: bool) -> AppResult<()> {
    let meta = connection_meta(connection)?;
    let settings = connection["settings"]
        .as_object_mut()
        .ok_or_else(|| invalid("远程桌面设置无效"))?;
    settings.remove("rdpCredential");
    let password = settings.remove("password");
    if credentials && meta.has_credentials {
        let target = rdp::RdpTarget::for_backup(meta.host, meta.port, meta.username)?;
        let password = text(password.as_ref(), "远程桌面密码", false)?;
        settings.insert(
            "rdpCredential".into(),
            Value::String(rdp::protect_password(target, password)?),
        );
    }
    Ok(())
}

/// 只恢复用户选中的连接和对应凭据，内嵌私钥去重后写入本机。
fn selected_payload(
    mut archive: NormalizedArchive,
    selected_ids: &[String],
    credentials: bool,
    startup_commands: bool,
) -> AppResult<Value> {
    let credentials = credentials && archive.includes_credentials;
    if selected_ids.is_empty() || selected_ids.len() > MAX_CONNECTIONS {
        return Err(invalid("请至少选择一个 SSH / RDP 配置"));
    }
    let selected = selected_ids
        .iter()
        .map(String::as_str)
        .collect::<HashSet<_>>();
    if selected.len() != selected_ids.len() {
        return Err(invalid("选择列表中存在重复连接 ID"));
    }
    let root = archive
        .payload
        .as_object_mut()
        .ok_or_else(|| invalid("服务器备份无效"))?;
    let (selected_groups, selected_tags) = {
        let source = root
            .get_mut("connections")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| invalid("服务器配置列表无效"))?;
        source.retain(|value| {
            value
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| selected.contains(id))
        });
        if source.len() != selected.len() {
            return Err(invalid("选择的服务器配置已不存在，请重新读取文件"));
        }

        let mut imported_keys = HashMap::<String, String>::new();
        for connection in source.iter_mut() {
            if connection["kind"] == "rdp" {
                restore_rdp(connection, credentials)?;
                continue;
            }
            let auth = connection
                .pointer_mut("/settings/auth")
                .and_then(Value::as_object_mut)
                .ok_or_else(|| invalid("SSH 认证配置无效"))?;
            let embedded = auth
                .remove(EMBEDDED_KEY)
                .and_then(|value| value.as_str().map(str::to_owned))
                .unwrap_or_default();
            if credentials
                && auth.get("type").and_then(Value::as_str) == Some("privateKey")
                && !embedded.is_empty()
            {
                let path = if let Some(path) = imported_keys.get(&embedded) {
                    path.clone()
                } else {
                    let passphrase = auth.get("passphrase").and_then(Value::as_str);
                    let directory = keys::ensure_ssh_dir()?;
                    let path = keys::import_private_key(&directory, &embedded, passphrase)?
                        .display()
                        .to_string();
                    imported_keys.insert(embedded, path.clone());
                    path
                };
                auth.insert("path".into(), Value::String(path));
            }
            redact_ssh(connection, credentials, startup_commands);
        }

        let selected_groups = source
            .iter()
            .filter_map(|value| value.get("group").and_then(Value::as_str))
            .map(str::to_owned)
            .collect::<HashSet<_>>();
        let selected_tags = source
            .iter()
            .filter_map(|value| value.get("tags").and_then(Value::as_array))
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<HashSet<_>>();
        (selected_groups, selected_tags)
    };
    if let Some(groups) = root.get_mut("groups").and_then(Value::as_array_mut) {
        groups.retain(|value| {
            value
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| selected_groups.contains(name))
        });
    }
    if let Some(tags) = root.get_mut("tags").and_then(Value::as_array_mut) {
        tags.retain(|value| {
            value
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| selected_tags.contains(name))
        });
    }
    root.insert("includesCredentials".into(), Value::Bool(credentials));
    Ok(archive.payload)
}

/// 在原生端打包所选服务器。只有加密备份才读取密钥文件、解开本机 RDP 凭据。
fn pack_servers(
    mut payload: Value,
    password: &str,
    include_credentials: bool,
) -> AppResult<Vec<u8>> {
    backup::valid_payload(&payload)?;
    if include_credentials && !(10..=1024).contains(&password.len()) {
        return Err(invalid("备份密码需为 10–1024 字节"));
    }
    // 沿用旧标记，避免通用备份入口把内嵌私钥和 RDP 密码返回给 WebView。
    payload["scope"] = Value::String("ssh".into());
    payload["includesCredentials"] = Value::Bool(include_credentials);
    let connections = payload
        .get_mut("connections")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| invalid("服务器配置列表无效"))?;
    if connections.is_empty() || connections.len() > MAX_CONNECTIONS {
        return Err(invalid("请至少选择一个 SSH / RDP 配置"));
    }
    for connection in connections {
        let meta = connection_meta(connection)?;
        if meta.kind == "rdp" {
            let settings = connection["settings"]
                .as_object_mut()
                .ok_or_else(|| invalid("远程桌面设置无效"))?;
            settings.remove("password");
            let credential = settings.remove("rdpCredential");
            if include_credentials {
                if let Some(credential) = credential {
                    let target = rdp::RdpTarget::for_backup(meta.host, meta.port, meta.username)?;
                    let secret =
                        rdp::open_password(&target, credential.as_str().unwrap_or_default())
                            .map_err(|_| {
                                invalid(format!(
                                    "无法读取「{}」的远程桌面密码，请重新保存密码后再导出",
                                    meta.name
                                ))
                            })?;
                    settings.insert("password".into(), Value::String(secret));
                }
            }
            continue;
        }
        if !include_credentials {
            redact_ssh(connection, false, false);
            continue;
        }
        let Some(auth) = connection
            .pointer_mut("/settings/auth")
            .and_then(Value::as_object_mut)
        else {
            return Err(invalid("SSH 认证配置无效"));
        };
        // 只接受 Rust 从本机路径读取到的内容，不信任 WebView 构造的内嵌密钥字段。
        auth.remove(EMBEDDED_KEY);
        if auth.get("type").and_then(Value::as_str) != Some("privateKey") {
            continue;
        }
        let path = text(auth.get("path"), "私钥路径", false)?;
        if path.is_empty() {
            continue;
        }
        let metadata = std::fs::metadata(&path).map_err(|_| {
            invalid(format!(
                "无法读取「{}」的私钥文件，请检查路径和权限",
                meta.name
            ))
        })?;
        if !metadata.is_file() || metadata.len() > keys::MAX_PRIVATE_KEY_BYTES as u64 {
            return Err(invalid(format!("私钥文件无效或过大：{path}")));
        }
        let contents = std::fs::read_to_string(&path)?;
        keys::backup_public_key(&contents, auth.get("passphrase").and_then(Value::as_str))
            .map_err(|_| {
                invalid(format!(
                    "无法解析「{}」的私钥，请检查文件格式和口令",
                    meta.name
                ))
            })?;
        auth.insert(EMBEDDED_KEY.into(), Value::String(contents));
    }
    backup::pack(payload, if include_credentials { password } else { "" })
}

/// 预览 SSH / RDP 元数据，不落盘私钥或回传登录密码。
#[tauri::command]
pub async fn ssh_config_backup_preview(
    window: WebviewWindow,
    path: String,
    password: String,
) -> AppResult<SshConfigPreview> {
    main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let archive = normalize(backup::read_archive(Path::new(&path), &password)?)?;
        let connections = archive
            .payload
            .get("connections")
            .and_then(Value::as_array)
            .ok_or_else(|| invalid("服务器配置列表无效"))?
            .iter()
            .map(connection_meta)
            .collect::<AppResult<Vec<_>>>()?;
        Ok(SshConfigPreview {
            source_format: archive.source_format,
            includes_credentials: archive.includes_credentials,
            includes_startup_commands: archive.includes_startup_commands,
            connections,
            warnings: archive.warnings,
        })
    })
    .await
    .map_err(|_| AppError::internal("读取 SSH / RDP 配置失败"))?
}

/// 用户确认后恢复选中服务器，保留原有 IPC 命令名称。
#[tauri::command]
pub async fn ssh_config_backup_import(
    window: WebviewWindow,
    path: String,
    password: String,
    selected_ids: Vec<String>,
    credentials: bool,
    startup_commands: bool,
) -> AppResult<Value> {
    main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let archive = normalize(backup::read_archive(Path::new(&path), &password)?)?;
        selected_payload(archive, &selected_ids, credentials, startup_commands)
    })
    .await
    .map_err(|_| AppError::internal("导入 SSH / RDP 配置失败"))?
}

/// 成功打包全部已选配置后再替换目标文件。
#[tauri::command]
pub async fn ssh_config_backup_write(
    window: WebviewWindow,
    path: String,
    payload: Value,
    password: String,
    include_credentials: bool,
) -> AppResult<()> {
    main_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = pack_servers(payload, &password, include_credentials)?;
        backup::write_archive(Path::new(&path), &bytes)
    })
    .await
    .map_err(|_| AppError::internal("导出 SSH / RDP 配置失败"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 创建只含虚构账号的混合备份，隔离测试与用户的连接和私钥目录。
    fn servers() -> Value {
        json!({
            "format": "miraihub-connections", "version": 1, "createdAt": 1,
            "connections": [
                {
                    "id": "s", "name": "Shell", "kind": "ssh", "host": "ssh.example",
                    "port": 22, "username": "root", "group": "Servers",
                    "settings": {
                        "auth": { "type": "password", "password": "ssh-test-secret" },
                        "proxy": { "kind": "http", "host": "proxy.example", "port": 8080,
                            "username": "proxy", "password": "proxy-test-secret" },
                        "startupCommand": "echo startup"
                    }
                },
                {
                    "id": "r", "name": "Desktop", "kind": "rdp", "host": "RDP.example",
                    "port": 3390, "username": "ACME\\operator", "group": "Servers",
                    "settings": { "resolution": { "width": 1920, "height": 1080 }, "scale": "actual" }
                }
            ],
            "groups": [{ "kind": "ssh", "name": "Servers", "id": "g", "createdAt": 1 }],
            "tags": []
        })
    }

    #[test]
    fn basic_servers_never_read_or_export_secrets() {
        let mut input = servers();
        input["connections"][1]["settings"]["rdpCredential"] = json!("device-secret");
        input["connections"][1]["settings"]["password"] = json!("injected-secret");
        assert!(pack_servers(input.clone(), "short", true).is_err());
        let basic = pack_servers(input.clone(), "", false).unwrap();
        let json = String::from_utf8(basic).unwrap();
        assert!(!json.contains("secret"));
        assert!(!json.contains("echo startup"));
        let archive = normalize(serde_json::from_str(&json).unwrap()).unwrap();
        assert!(!archive.includes_credentials);
        let selected = selected_payload(archive, &["r".into()], true, false).unwrap();
        assert_eq!(selected["connections"].as_array().unwrap().len(), 1);
        assert_eq!(selected["connections"][0]["username"], "ACME\\operator");
        assert_eq!(selected["connections"][0]["settings"]["scale"], "actual");
        assert_eq!(selected["groups"].as_array().unwrap().len(), 1);
        input["connections"][0]["settings"]["auth"] = json!({
            "type": "privateKey", "path": "missing-secret-key", "passphrase": "key-secret",
            "privateKeyContents": "injected-secret"
        });
        assert!(!String::from_utf8(pack_servers(input, "", false).unwrap())
            .unwrap()
            .contains("secret"));
    }

    #[cfg(windows)]
    #[test]
    fn encrypted_servers_restore_rdp_for_the_current_user_and_keep_passwords_out_of_preview() {
        let target = || {
            rdp::RdpTarget::for_backup("rdp.example".into(), 3390, "ACME\\operator".into()).unwrap()
        };
        let mut input = servers();
        let credential = rdp::protect_password(target(), "rdp-test-secret".into()).unwrap();
        input["connections"][1]["settings"]["rdpCredential"] = json!(credential);
        let mut wrong_target = input.clone();
        wrong_target["connections"][1]["port"] = json!(3389);
        assert!(pack_servers(wrong_target, "test-passphrase", true).is_err());
        let bytes = pack_servers(input, "test-passphrase", true).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("test-secret"));
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), &bytes).unwrap();
        let mut decoded = backup::read_archive(file.path(), "test-passphrase").unwrap();
        let desktop = &decoded["connections"][1];
        assert!(desktop["settings"].get("rdpCredential").is_none());
        let meta = connection_meta(desktop).unwrap();
        assert_eq!(meta.kind, "rdp");
        assert!(meta.has_credentials);
        assert!(!serde_json::to_string(&meta)
            .unwrap()
            .contains("test-secret"));
        decoded["connections"][1]["settings"]["rdpCredential"] = json!("untrusted-device");
        let ids = ["s".into(), "r".into()];
        let basic =
            selected_payload(normalize(decoded.clone()).unwrap(), &ids, false, false).unwrap();
        assert!(!basic.to_string().contains("test-secret"));
        assert!(!basic.to_string().contains("rdpCredential"));
        let restored = selected_payload(normalize(decoded).unwrap(), &ids, true, false).unwrap();
        let ssh = &restored["connections"][0]["settings"];
        assert_eq!(ssh["auth"]["password"], "ssh-test-secret");
        assert_eq!(ssh["proxy"]["password"], "proxy-test-secret");
        assert_eq!(ssh["startupCommand"], "");
        let rdp = &restored["connections"][1]["settings"];
        assert!(rdp.get("password").is_none());
        assert_eq!(rdp["resolution"]["width"], 1920);
        assert_eq!(
            rdp::open_password(&target(), rdp["rdpCredential"].as_str().unwrap()).unwrap(),
            "rdp-test-secret"
        );
    }

    #[test]
    fn private_key_files_are_embedded_and_can_be_previewed_above_the_text_limit() {
        use russh::keys::{ssh_key::LineEnding, Algorithm, PrivateKey};
        let mut key = PrivateKey::random(&mut rand::thread_rng(), Algorithm::Ed25519).unwrap();
        key.set_comment("x".repeat(MAX_FIELD));
        let pem = key.to_openssh(LineEnding::LF).unwrap();
        assert!(pem.len() > MAX_FIELD);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test-key");
        let mut input = servers();
        input["connections"][0]["settings"]["auth"] = json!({
            "type": "privateKey", "path": path, "passphrase": "test-key-phrase",
            "privateKeyContents": "untrusted"
        });
        assert!(pack_servers(input.clone(), "test-passphrase", true).is_err());
        std::fs::write(&path, pem.as_bytes()).unwrap();
        let packed = pack_servers(input, "test-passphrase", true).unwrap();
        let archive = dir.path().join("test.json");
        std::fs::write(&archive, packed).unwrap();
        let data = normalize(backup::read_archive(&archive, "test-passphrase").unwrap()).unwrap();
        let ssh = &data.payload["connections"][0];
        assert!(connection_meta(ssh).unwrap().has_credentials);
        let auth = &ssh["settings"]["auth"];
        assert_eq!(auth[EMBEDDED_KEY].as_str(), Some(pem.as_str()));
        assert_eq!(auth["passphrase"], "test-key-phrase");
        let basic = selected_payload(data, &["s".into()], false, false).unwrap();
        assert!(!basic.to_string().contains(EMBEDDED_KEY));
        assert_eq!(basic["connections"][0]["settings"]["auth"]["path"], "");
    }

    fn legacy() -> Value {
        json!({
            "type": "YxcrHub.ssh-configs",
            "version": 1,
            "exportedAt": "2026-09-07T08:36:35.131Z",
            "configs": [
                {
                    "id": "ssh-1", "name": "Server", "host": "server.example", "port": "22",
                    "username": "root", "groupId": "group-1", "note": "legacy", "env": "prod",
                    "colorTag": "green", "authType": "password", "password": "secret",
                    "privateKey": "", "passphrase": "", "tunnels": [], "envVars": [],
                    "proxy": { "type": "none" },
                    "advanced": { "timeout": "10", "keepalive": "60", "initCommand": "pwd", "startupScript": "" }
                },
                { "id": "local-1", "kind": "local" }
            ],
            "groups": [{ "id": "group-1", "name": "Production" }]
        })
    }

    #[test]
    fn legacy_archives_are_normalized_without_local_terminals() {
        let normalized = normalize_legacy(legacy()).unwrap();
        assert_eq!(
            normalized.payload["connections"].as_array().unwrap().len(),
            1
        );
        assert_eq!(normalized.payload["connections"][0]["group"], "Production");
        assert_eq!(normalized.payload["connections"][0]["port"], 22);
        assert_eq!(
            normalized.payload["connections"][0]["settings"]["startupCommand"],
            "pwd"
        );
        assert!(normalized.includes_credentials);
        assert!(normalized.includes_startup_commands);
        assert_eq!(normalized.warnings.len(), 1);
    }

    #[test]
    fn basic_import_strips_credentials_and_commands() {
        let normalized = normalize_legacy(legacy()).unwrap();
        let selected = selected_payload(normalized, &["ssh-1".into()], false, false).unwrap();
        assert_eq!(
            selected["connections"][0]["settings"]["auth"]["password"],
            ""
        );
        assert_eq!(selected["connections"][0]["settings"]["startupCommand"], "");
        assert_eq!(selected["includesCredentials"], false);
    }

    #[test]
    fn legacy_proxy_is_imported_and_its_password_is_redactable() {
        let mut archive = legacy();
        archive["configs"][0]["proxy"] = json!({
            "type": "socks5", "host": "127.0.0.1", "port": "7890",
            "username": "kuriyama", "password": "mirai"
        });
        // 代理类型认识、隧道为空：不该再报"已忽略"
        let normalized = normalize_legacy(archive).unwrap();
        assert_eq!(normalized.warnings.len(), 1, "{:?}", normalized.warnings);
        let proxy = &normalized.payload["connections"][0]["settings"]["proxy"];
        assert_eq!(proxy["kind"], "socks5");
        assert_eq!(proxy["host"], "127.0.0.1");
        assert_eq!(proxy["port"], 7890);
        assert_eq!(proxy["username"], "kuriyama");

        let selected = selected_payload(normalized, &["ssh-1".into()], false, true).unwrap();
        let proxy = &selected["connections"][0]["settings"]["proxy"];
        assert_eq!(proxy["kind"], "socks5");
        assert_eq!(proxy["password"], "");
    }

    #[test]
    fn unknown_legacy_proxy_type_is_dropped_with_warning() {
        let mut archive = legacy();
        archive["configs"][0]["proxy"] =
            json!({ "type": "socks4", "host": "1.2.3.4", "port": "1080" });
        let normalized = normalize_legacy(archive).unwrap();
        assert!(normalized.payload["connections"][0]["settings"]
            .get("proxy")
            .is_none());
        assert_eq!(normalized.warnings.len(), 2, "{:?}", normalized.warnings);
    }
}

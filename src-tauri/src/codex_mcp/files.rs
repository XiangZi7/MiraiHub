//! 只在已授权的 SSH 会话和目录内操作文本文件。请求数据不进入命令行。
use crate::{
    error::{AppError, AppResult},
    ssh::{shell::quote, SessionManager},
};
use russh::ChannelMsg;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::time::{timeout, timeout_at, Instant};

const SCRIPT: &str = include_str!("files.py");
const TEXT_LIMIT: usize = 256 * 1024;
const LIST_LIMIT: usize = 200;
// 允许 JSON 将引号、反斜杠与换行转义为两个字节。
const WIRE_LIMIT: usize = TEXT_LIMIT * 2 + 16 * 1024;
const STDERR_LIMIT: usize = 16 * 1024;

/// 路径组件必须是单个普通名称，拒绝空组件和跨平台分隔符。
fn valid_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..")
        && name.len() <= 255
        && !name.contains(['/', '\\', ':'])
        && !name.chars().any(char::is_control)
}

fn restricted(path: &str) -> bool {
    matches!(path.split('/').next(), Some("proc" | "dev" | "sys"))
}

/// 仅精确的 / 代表整台机器，空路径和重复分隔符不能隐式扩大授权。
fn checked_root(root: &str) -> AppResult<&str> {
    if root == "/" {
        return Ok(root);
    }
    let root = root.strip_suffix('/').unwrap_or(root);
    if root.len() > 4096
        || !root.starts_with('/')
        || !root[1..].split('/').all(valid_name)
        || restricted(&root[1..])
    {
        return Err(AppError::invalid_input(
            "请指定 SSH 绝对路径，不能授权 /proc、/sys 或 /dev",
        ));
    }
    Ok(root)
}

/// 客户端传入与远端返回的内容都必须是有界的 UTF-8 文本。
fn check_text(content: &str) -> AppResult<()> {
    if content.len() > TEXT_LIMIT
        || content
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Err(AppError::invalid_input(
            "仅支持不超过 256 KiB 的 UTF-8 文本",
        ));
    }
    Ok(())
}

/// 工具名与路径分别校验，不允许调用者附带授权目录、会话或额外操作。
fn arguments<'a>(root: &str, tool: &str, args: &'a Value) -> AppResult<(&'a str, &'a str)> {
    let invalid = || AppError::invalid_input("SSH 文件工具参数无效，请使用授权范围内的路径");
    let write = match tool {
        "ssh_list" | "ssh_read" | "ssh_delete" => false,
        "ssh_create" | "ssh_update" => true,
        _ => return Err(invalid()),
    };
    let args = args.as_object().ok_or_else(invalid)?;
    if args
        .keys()
        .any(|key| key != "path" && !(write && key == "content"))
    {
        return Err(invalid());
    }
    let path = match args.get("path") {
        None if tool == "ssh_list" => "",
        Some(Value::String(path)) if tool == "ssh_list" && matches!(path.as_str(), "" | ".") => "",
        Some(Value::String(path)) if tool == "ssh_list" && root == "/" && path == "/" => "/",
        Some(Value::String(path)) if path.len() <= 4096 => {
            let relative = if root == "/" {
                path.strip_prefix('/').unwrap_or(path)
            } else {
                path.as_str()
            };
            if !relative.split('/').all(valid_name) || (root == "/" && restricted(relative)) {
                return Err(invalid());
            }
            path.as_str()
        }
        _ => return Err(invalid()),
    };
    let content = if write {
        let text = args
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        check_text(text)?;
        text
    } else {
        ""
    };
    Ok((path, content))
}

/// 对外只返回固定错误，避免泄露绝对路径、SSH 端点和解释器诊断。
fn unavailable() -> AppError {
    AppError::network("SSH 文件操作未完成，请检查会话、目录权限、文件类型及远端 Python 3 环境")
}

/// 使用独立通道传入 JSON，限制通道建立、收发、等待退出的总时长与响应字节数。
async fn execute(
    manager: &SessionManager,
    session_id: &str,
    root: &str,
    tool: &str,
    path: &str,
    content: &str,
) -> AppResult<Vec<u8>> {
    let root = checked_root(root)?;
    let input = serde_json::to_vec(&(tool, root, path, content)).map_err(|_| unavailable())?;
    let session = manager.get(session_id).await.map_err(|_| unavailable())?;
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut channel = timeout_at(deadline, session.open_exec_channel())
        .await
        .map_err(|_| unavailable())?
        .map_err(|_| unavailable())?;
    let operation = async {
        let command = format!(
            "PATH=/usr/bin:/bin:/usr/local/bin python3 -I -S -B -X utf8 -c {}",
            quote(SCRIPT)
        );
        channel
            .exec(true, command)
            .await
            .map_err(|_| unavailable())?;
        channel
            .data(input.as_slice())
            .await
            .map_err(|_| unavailable())?;
        channel.eof().await.map_err(|_| unavailable())?;
        let mut output = Vec::new();
        let mut stderr_left = STDERR_LIMIT;
        let mut success = false;
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } if data.len() <= WIRE_LIMIT - output.len() => {
                    output.extend_from_slice(&data);
                }
                // shell 启动警告不代表脚本失败。只计量、不保存或转发 stderr。
                ChannelMsg::ExtendedData { data, ext: 1 } if data.len() <= stderr_left => {
                    stderr_left -= data.len();
                }
                ChannelMsg::ExitStatus { exit_status: 0 } => success = true,
                ChannelMsg::Close => break,
                ChannelMsg::Data { .. }
                | ChannelMsg::ExtendedData { .. }
                | ChannelMsg::ExitStatus { .. }
                | ChannelMsg::ExitSignal { .. }
                | ChannelMsg::Failure => return Err(unavailable()),
                _ => {}
            }
        }
        if !success {
            return Err(unavailable());
        }
        Ok(output)
    };
    let result = timeout_at(deadline, operation).await;
    if !matches!(result, Ok(Ok(_))) {
        let _ = timeout(Duration::from_secs(1), channel.close()).await;
    }
    result.map_err(|_| unavailable())?
}

/// 按工具解析最小响应，禁止将额外的远端输出原样透传。
fn reply(tool: &str, path: &str, output: &[u8]) -> AppResult<Value> {
    match tool {
        "ssh_list" => {
            let mut items: Vec<(String, Option<u64>)> =
                serde_json::from_slice(output).map_err(|_| unavailable())?;
            if items.len() > LIST_LIMIT + 1 || items.iter().any(|(name, _)| !valid_name(name)) {
                return Err(unavailable());
            }
            let truncated = items.len() > LIST_LIMIT;
            items.truncate(LIST_LIMIT);
            items.sort_unstable();
            let entries: Vec<_> = items
                .into_iter()
                .map(|(name, size)| match size {
                    Some(size) => json!({"name":name, "kind":"file", "size":size}),
                    None => json!({"name":name, "kind":"directory"}),
                })
                .collect();
            Ok(json!({"path":path, "entries":entries, "truncated":truncated}))
        }
        "ssh_read" => {
            let content: String = serde_json::from_slice(output).map_err(|_| unavailable())?;
            check_text(&content)?;
            Ok(json!({"path":path, "content":content}))
        }
        "ssh_create" | "ssh_update" | "ssh_delete" if output == b"true" => {
            Ok(json!({"path":path, "ok":true}))
        }
        _ => Err(unavailable()),
    }
}

/// 授权时只检查真实目录与运行环境，不读取其中的文件。
pub(super) async fn validate(
    manager: &SessionManager,
    session_id: &str,
    root: &str,
) -> AppResult<()> {
    let output = execute(manager, session_id, root, "validate", "", "").await?;
    if output != b"true" {
        return Err(unavailable());
    }
    Ok(())
}

/// 上层核准会话与动作后，仍须为每次调用重新打开并核对授权目录。
pub(super) async fn call(
    manager: &SessionManager,
    session_id: &str,
    root: &str,
    tool: &str,
    args: Value,
) -> AppResult<Value> {
    let (path, content) = arguments(root, tool, &args)?;
    let output = execute(manager, session_id, root, tool, path, content).await?;
    reply(tool, path, &output)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 授权根与调用方路径分别校验，无法互相覆盖。
    #[test]
    fn root_and_relative_names_are_checked_independently() {
        assert_eq!(checked_root("/srv/项目/").unwrap(), "/srv/项目");
        for root in [
            "",
            "//",
            "~",
            "srv",
            "/./srv",
            "/a/../b",
            "/dev",
            "/proc/self",
            "/sys/kernel",
        ] {
            assert!(checked_root(root).is_err(), "{root}");
        }
        for path in [
            "../data", "/file", "x//file", "a/.", "a/../b", "a\\b", "C:/file", "a\nb", "x/",
        ] {
            assert!(
                arguments("/srv", "ssh_list", &json!({"path":path})).is_err(),
                "{path}"
            );
        }
        assert_eq!(arguments("/srv", "ssh_list", &json!({})).unwrap(), ("", ""));
        assert!(arguments("/srv", "ssh_read", &json!({"path":"."})).is_err());
        assert!(arguments("/srv", "ssh_read", &json!({"path":"文档/说明.txt"})).is_ok());
    }

    #[test]
    fn machine_grant_accepts_absolute_paths_but_excludes_special_directories() {
        assert_eq!(checked_root("/").unwrap(), "/");
        for path in ["", ".", "/"] {
            let args = json!({"path":path});
            assert!(arguments("/", "ssh_list", &args).is_ok());
            assert!(arguments("/", "ssh_read", &args).is_err());
        }
        assert!(arguments("/srv", "ssh_list", &json!({"path":"/"})).is_err());
        for path in ["/data/资料.txt", "home/file", "/process", "home/dev/file"] {
            let args = json!({"path":path});
            assert_eq!(arguments("/", "ssh_read", &args).unwrap().0, path);
        }
        for path in [
            "/proc",
            "proc/self",
            "/dev/null",
            "sys",
            "/sys/kernel",
            "//home",
            "/./data",
            "../file",
            "/home/../file",
            "data//file",
            "/data/",
            "/home\\file",
        ] {
            let args = json!({"path":path});
            assert!(arguments("/", "ssh_list", &args).is_err(), "{path}");
            assert!(arguments("/", "ssh_delete", &args).is_err(), "{path}");
        }
    }

    /// 各工具严格区分允许的输入，文本上限按字节计算。
    #[test]
    fn operations_have_closed_schemas_and_utf8_byte_limits() {
        for args in [
            json!({"path":"abc","root":"/srv"}),
            json!({"path":"abc","sessionId":"s"}),
            json!({"path":"abc","content":""}),
            json!({"path":null}),
        ] {
            assert!(arguments("/srv", "ssh_delete", &args).is_err());
        }
        assert!(arguments("/", "validate", &json!({})).is_err());
        assert!(arguments("/", "ssh_create", &json!({"path":"file"})).is_err());
        assert!(arguments("/", "ssh_update", &json!({"path":"file","content":"a\0b"})).is_err());
        assert!(check_text(&"a".repeat(TEXT_LIMIT)).is_ok());
        assert!(check_text(&"字".repeat(TEXT_LIMIT / 3 + 1)).is_err());
    }

    /// 未知响应不得穿透错误边界，大目录只返回有限条目。
    #[test]
    fn replies_are_bounded_and_never_expose_remote_diagnostics() {
        let items = vec![("file", Some(10)); LIST_LIMIT + 1];
        let output = serde_json::to_vec(&items).unwrap();
        let value = reply("ssh_list", "", &output).unwrap();
        assert_eq!(value["entries"].as_array().unwrap().len(), LIST_LIMIT);
        assert_eq!(value["truncated"], true);
        assert!(reply("ssh_list", "", br#"[["../other",123]]"#).is_err());
        assert!(reply("ssh_read", "f", br#""\u0000""#).is_err());
        for op in [
            "ssh_list",
            "ssh_read",
            "ssh_create",
            "ssh_update",
            "ssh_delete",
        ] {
            let error = reply(op, "f", b"private-server-error").unwrap_err();
            assert!(!error.message.contains("private-server-error"));
        }
    }
}

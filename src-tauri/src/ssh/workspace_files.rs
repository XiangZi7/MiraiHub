//! 双栏文件浏览、本地拖入复制与目录同步扫描。
pub mod directory_sync;
pub mod local_copy;
use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use tauri::WebviewWindow;
use tauri_plugin_opener::OpenerExt;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    path: String,
    name: String,
    directory: bool,
    size: u64,
    modified_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    included: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalListing {
    path: String,
    parent: Option<String>,
    entries: Vec<FileEntry>,
}

/// 本地拖入与远端粘贴共用的重名规则。目录和点文件在原名末尾编号。
pub(crate) fn numbered_copy_name(name: &OsStr, directory: bool, index: u32) -> OsString {
    if index == 0 {
        return name.to_owned();
    }
    // 直接在文件名内寻找扩展名，远端 Unix 文件名中的反斜杠在 Windows 上也是普通字符。
    let parts = if directory {
        None
    } else if let Some(text) = name.to_str() {
        text.rsplit_once('.')
            .filter(|(stem, _)| !stem.is_empty())
            .map(|(stem, ext)| (OsStr::new(stem), OsStr::new(ext)))
    } else {
        let path = Path::new(name);
        path.file_stem().zip(path.extension())
    };
    let mut result = parts.map_or(name, |(stem, _)| stem).to_owned();
    result.push(index.to_string());
    if let Some((_, extension)) = parts {
        result.push(".");
        result.push(extension);
    }
    result
}

/// Windows 规范化路径用于 IO，但展示时移除扩展路径前缀，UNC 路径仍保留服务器名。
fn display_local_path(path: &Path) -> String {
    let value = path.to_string_lossy();
    if let Some(rest) = value.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else {
        value.strip_prefix(r"\\?\").unwrap_or(&value).to_owned()
    }
}

/// 在阻塞线程读取本地目录，不跟随符号链接；空路径优先对应系统桌面。
fn local_listing(path: &Path) -> AppResult<LocalListing> {
    let path = std::fs::canonicalize(path)?;
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(&path)? {
        let entry = entry?;
        let meta = std::fs::symlink_metadata(entry.path())?;
        if meta.is_symlink() || (!meta.is_dir() && !meta.is_file()) {
            continue;
        }
        if entries.len() >= 10000 {
            return Err(AppError::invalid_input(
                "目录超过 10000 项，请选择更小的目录",
            ));
        }
        entries.push(FileEntry {
            path: display_local_path(&entry.path()),
            name: entry.file_name().to_string_lossy().into_owned(),
            directory: meta.is_dir(),
            size: meta.len(),
            modified_at: meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |time| time.as_millis() as i64),
            included: None,
            sha256: None,
        });
    }
    entries.sort_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(LocalListing {
        parent: path.parent().map(display_local_path),
        path: display_local_path(&path),
        entries,
    })
}

#[tauri::command]
pub async fn local_list_directory(window: WebviewWindow, path: String) -> AppResult<LocalListing> {
    super::tunnels::main_window(&window)?;
    let path = if path.is_empty() {
        dirs::desktop_dir()
            .filter(|path| path.is_dir())
            .or_else(dirs::home_dir)
            .ok_or_else(|| AppError::internal("无法定位桌面目录"))?
    } else {
        PathBuf::from(path)
    };
    tokio::task::spawn_blocking(move || local_listing(&path))
        .await
        .map_err(|_| AppError::internal("读取本地目录失败"))?
}

/// 通过系统文件关联打开本地面板中的普通文件。
#[tauri::command]
pub async fn local_open_file(window: WebviewWindow, path: String) -> AppResult<()> {
    super::tunnels::main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        let file = Path::new(&path);
        if !file.is_absolute() || !std::fs::symlink_metadata(file)?.is_file() {
            return Err(AppError::invalid_input("请选择本地文件"));
        }
        window
            .opener()
            .open_path(path, None::<&str>)
            .map_err(|error| AppError::internal(error.to_string()))
    })
    .await
    .map_err(|_| AppError::internal("打开文件失败"))?
}

/// 跨平台同步只接收单个文件名，避免远端名称在 Windows 上变成路径或备用数据流。
pub(super) fn valid_name(name: &str) -> bool {
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (base.len() == 4
            && (base.starts_with("COM") || base.starts_with("LPT"))
            && matches!(base.as_bytes()[3], b'1'..=b'9'))
    {
        return false;
    }

    !name.is_empty()
        && !matches!(name, "." | "..")
        && !name.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
        && !name.ends_with([' ', '.'])
        && !name.chars().any(char::is_control)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_names_that_can_escape_the_selected_directory() {
        for name in [
            "..", "a/b", "a\\b", "C:", "a:stream", "a\n", "CON", "LPT1.txt", "file. ",
        ] {
            assert!(!valid_name(name));
        }
        for name in ["hello.txt", "中文.log", ".env"] {
            assert!(valid_name(name));
        }
    }
}

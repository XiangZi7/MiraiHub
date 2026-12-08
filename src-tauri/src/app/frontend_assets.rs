use std::{borrow::Cow, collections::BTreeMap, env, fs, io, path::PathBuf};

use sha2::{Digest, Sha256};
use tauri::{
    utils::assets::{AssetKey, AssetsIter, CspHash},
    Assets, Runtime,
};
use windows::{
    core::w,
    Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK},
};

const MANIFEST_DIGEST: &[u8; 32] = include_bytes!(concat!(env!("OUT_DIR"), "/frontend.sha256"));

pub(super) struct FrontendAssets {
    directory: PathBuf,
    files: BTreeMap<String, String>,
}

impl FrontendAssets {
    /// 在 WebView 创建前检查安装目录的前端入口，缺失或损坏时提示用户修复。
    pub(super) fn load() -> Option<Self> {
        match Self::open() {
            Ok(assets) => Some(assets),
            Err(error) => {
                eprintln!("加载 Windows 前端资源失败: {error}");
                // SAFETY: 两个字符串均为静态的以空字符结尾的 UTF-16 字符串。
                unsafe {
                    MessageBoxW(
                        None,
                        w!("前端资源缺失或与当前版本不匹配。请重新安装 MiraiHub，或完整解压便携版后再打开。"),
                        w!("MiraiHub"),
                        MB_OK | MB_ICONERROR,
                    );
                }
                None
            }
        }
    }

    /// 校验散文件清单与启动入口，确保本地前端属于当前 EXE。
    fn open() -> io::Result<Self> {
        let executable = env::current_exe()?;
        let directory = executable
            .parent()
            .ok_or_else(|| io::Error::other("无法定位 MiraiHub 安装目录"))?
            .join("dist");
        let bytes = fs::read(directory.join("frontend.ini"))?;
        if <[u8; 32]>::from(Sha256::digest(&bytes)) != *MANIFEST_DIGEST {
            return Err(io::Error::other("前端清单校验失败"));
        }
        let code_units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        let manifest = String::from_utf16(&code_units).map_err(io::Error::other)?;
        let files = manifest
            .lines()
            .skip(1)
            .map(|line| {
                let (name, digest) = line
                    .split_once('=')
                    .ok_or_else(|| io::Error::other("前端清单格式无效"))?;
                Ok::<_, io::Error>((name.to_owned(), digest.to_owned()))
            })
            .collect::<io::Result<_>>()?;
        let assets = Self { directory, files };
        for page in ["index.html", "splash.html"] {
            if assets.read_asset(page).is_none() {
                return Err(io::Error::other(format!("前端入口 {page} 缺失或损坏")));
            }
        }
        Ok(assets)
    }

    /// 按需读取已列入清单的散文件，并在交给 WebView 前核对内容。
    fn read_asset(&self, name: &str) -> Option<Vec<u8>> {
        let digest = self.files.get(name)?;
        let bytes = fs::read(self.directory.join(name)).ok()?;
        (format!("{:x}", Sha256::digest(&bytes)) == *digest).then_some(bytes)
    }
}

impl<R: Runtime> Assets<R> for FrontendAssets {
    /// 由 Tauri 原有应用协议解析请求并返回匹配文件。
    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        self.read_asset(key.as_ref().strip_prefix('/')?)
            .map(Cow::Owned)
    }

    /// 提供 Tauri 约定的资源键和文件内容。
    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(self.files.keys().filter_map(|name| {
            self.read_asset(name)
                .map(|bytes| (Cow::Owned(format!("/{name}")), Cow::Owned(bytes)))
        }))
    }

    /// 当前 Windows 构建未配置 CSP；与 Tauri 处理空 CSP 的行为一致。
    fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

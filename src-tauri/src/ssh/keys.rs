//! 本地 SSH 密钥管理：扫描、生成、删除。
//!
//! 只碰 `~/.ssh` 目录。私钥内容从不离开这一层 ——
//! 对外暴露的 `SshKeyInfo` 只含公钥、指纹这类公开信息。

use std::fs;
use std::path::{Path, PathBuf};

use russh::keys::ssh_key::private::RsaKeypair;
use russh::keys::{Algorithm, EcdsaCurve, HashAlg, PrivateKey, PublicKey};

use super::error::{SshError, SshResult};
use super::models::{GenerateKeyRequest, SshKeyInfo, SshKeyKind};

/// RSA 默认位数。与 ssh-keygen 的现代推荐一致
const DEFAULT_RSA_BITS: u32 = 4096;

/// 备份读写和导入使用相同的单把私钥大小上限。
pub(super) const MAX_PRIVATE_KEY_BYTES: usize = 1024 * 1024;

/// 扫描时跳过的文件：这些不是私钥。
const SKIP_FILES: &[&str] = &[
    "known_hosts",
    "known_hosts.old",
    "authorized_keys",
    "config",
    "agent.env",
];

/// 定位 `~/.ssh`。目录不存在时不创建 —— 扫描场景下空目录和不存在等价。
pub fn ssh_dir() -> SshResult<PathBuf> {
    dirs::home_dir()
        .map(|home| home.join(".ssh"))
        .ok_or(SshError::NoHomeDir)
}

/// 确保 `~/.ssh` 存在，生成或导入密钥时由本机决定目录。
pub(super) fn ensure_ssh_dir() -> SshResult<PathBuf> {
    let dir = ssh_dir()?;
    if !dir.exists() {
        fs::create_dir_all(&dir)?;
        restrict_dir_permissions(&dir)?;
    }
    Ok(dir)
}

/// 扫描 `~/.ssh` 下的所有私钥。
///
/// 判定标准是"存在同名 .pub 公钥"，而不是去试解析每个文件：
/// 私钥可能带口令解不开，但公钥总是明文可读的，
/// 这样加密私钥也能被正常列出，且不必向用户索要口令。
pub fn list_keys() -> SshResult<Vec<SshKeyInfo>> {
    let dir = ssh_dir()?;
    if !dir.exists() {
        return Ok(Vec::new());
    }

    let mut keys = Vec::new();

    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        let path = entry.path();

        if !path.is_file() {
            continue;
        }

        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };

        // 公钥自身、以及已知的非密钥文件都跳过
        if name.ends_with(".pub") || SKIP_FILES.contains(&name) {
            continue;
        }

        // 没有配套公钥的，不认为是密钥
        let pub_path = path.with_file_name(format!("{name}.pub"));
        if !pub_path.exists() {
            continue;
        }

        match read_key_info(&path, &pub_path) {
            Ok(info) => keys.push(info),
            // 单个密钥读失败不该让整个列表挂掉，记日志跳过
            Err(err) => log::warn!("跳过密钥 {}：{err}", path.display()),
        }
    }

    // 按修改时间倒序：最近生成/使用的排前面
    keys.sort_by_key(|key| std::cmp::Reverse(key.modified_at));

    Ok(keys)
}

/// 读取单个密钥对的信息。
fn read_key_info(private_path: &Path, public_path: &Path) -> SshResult<SshKeyInfo> {
    let pub_text = fs::read_to_string(public_path)?;
    let pub_text = pub_text.trim();

    let public_key = PublicKey::from_openssh(pub_text).map_err(SshError::KeyFormat)?;

    // 注释在 PublicKey 里，但 OpenSSH 公钥文件的第三段才是完整注释，
    // 优先取文件里的原文，解析结果作兜底
    let comment = pub_text
        .split_whitespace()
        .skip(2)
        .collect::<Vec<_>>()
        .join(" ");
    let comment = if comment.is_empty() {
        public_key.comment().to_owned()
    } else {
        comment
    };

    let label = private_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_owned();

    let modified_at = fs::metadata(private_path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|dur| dur.as_millis() as i64)
        .unwrap_or_default();

    Ok(SshKeyInfo {
        id: private_path.display().to_string(),
        label,
        kind: kind_of(public_key.algorithm()),
        bits: bits_of(&public_key),
        fingerprint: public_key.fingerprint(HashAlg::Sha256).to_string(),
        public_key: pub_text.to_owned(),
        comment,
        encrypted: is_encrypted(private_path)?,
        modified_at,
    })
}

/// 私钥是否带口令。
///
/// 直接读文件头判断，而不是尝试空口令解密：
/// 后者对某些实现会触发耗时的 KDF 计算，扫描整个目录时代价明显。
fn is_encrypted(path: &Path) -> SshResult<bool> {
    let text = fs::read_to_string(path)?;

    // 传统 PEM 格式：带 Proc-Type: 4,ENCRYPTED 头
    if text.contains("ENCRYPTED") {
        return Ok(true);
    }

    // OpenSSH 新格式：解析后看 is_encrypted 标志，
    // 这一步只解外层结构、不做 KDF，很快
    match PrivateKey::from_openssh(&text) {
        Ok(key) => Ok(key.is_encrypted()),
        // 解不开多半就是加密的，保守报 true
        Err(_) => Ok(true),
    }
}

/// russh 的算法枚举 → 我们对外的三分类。
fn kind_of(algorithm: Algorithm) -> SshKeyKind {
    match algorithm {
        Algorithm::Ed25519 => SshKeyKind::Ed25519,
        Algorithm::Ecdsa { .. } => SshKeyKind::Ecdsa,
        // Rsa 及其余（含 SK 变体）统一归到 rsa 展示
        _ => SshKeyKind::Rsa,
    }
}

/// 密钥位数。
fn bits_of(key: &PublicKey) -> u32 {
    match key.algorithm() {
        Algorithm::Ed25519 => 256,
        Algorithm::Ecdsa { curve } => match curve {
            EcdsaCurve::NistP256 => 256,
            EcdsaCurve::NistP384 => 384,
            EcdsaCurve::NistP521 => 521,
        },
        // RSA 的位数要从模数长度算，拿不到时按最常见的 3072 兜底
        _ => key
            .key_data()
            .rsa()
            .map(|rsa| (rsa.n.as_bytes().len() * 8) as u32)
            .unwrap_or(3072),
    }
}

/// 生成新密钥对，写入 `~/.ssh`。
pub fn generate_key(request: &GenerateKeyRequest) -> SshResult<SshKeyInfo> {
    validate_label(&request.label)?;

    let dir = ensure_ssh_dir()?;
    let private_path = dir.join(&request.label);
    let public_path = dir.join(format!("{}.pub", request.label));

    // 不覆盖已有密钥：覆盖等于把用户既有的授权全废掉，必须显式先删
    if private_path.exists() || public_path.exists() {
        return Err(SshError::KeyExists(request.label.clone()));
    }

    let mut private_key = generate_private_key(request)?;

    let comment = request.comment.clone().unwrap_or_else(default_comment);
    private_key.set_comment(&comment);

    // 空口令视为不加密：前端把"不设口令"表达成空串更自然
    let passphrase = request
        .passphrase
        .as_deref()
        .filter(|value| !value.is_empty());

    let line_ending = russh::keys::ssh_key::LineEnding::LF;
    let private_pem = match passphrase {
        Some(pass) => private_key
            .encrypt(&mut rand::thread_rng(), pass)?
            .to_openssh(line_ending)?,
        None => private_key.to_openssh(line_ending)?,
    };
    let public_openssh = private_key.public_key().to_openssh()?;

    write_private_key(&private_path, private_pem.as_bytes())?;

    // 私钥已经落盘后，公钥写失败必须回滚私钥。
    // 否则下次重试会报“密钥已存在”，但列表又因为缺 .pub 看不到这把半成品。
    if let Err(err) = fs::write(&public_path, format!("{public_openssh}\n")) {
        let _ = fs::remove_file(&private_path);
        return Err(SshError::Io(err));
    }

    read_key_info(&private_path, &public_path)
}

/// 按请求的算法生成私钥。
///
/// RSA 单独走 `RsaKeypair::random`：`PrivateKey::random` 对 RSA 写死了
/// 4096 位，用户选 2048/3072 会被静默忽略 —— 界面上给了选项就得生效。
fn generate_private_key(request: &GenerateKeyRequest) -> SshResult<PrivateKey> {
    let mut rng = rand::thread_rng();

    let key = match request.kind {
        SshKeyKind::Ed25519 => PrivateKey::random(&mut rng, Algorithm::Ed25519)?,
        SshKeyKind::Ecdsa => PrivateKey::random(
            &mut rng,
            Algorithm::Ecdsa {
                curve: EcdsaCurve::NistP256,
            },
        )?,
        SshKeyKind::Rsa => {
            let bits = validate_rsa_bits(request.bits)?;
            let keypair = RsaKeypair::random(&mut rng, bits).map_err(SshError::KeyFormat)?;
            PrivateKey::from(keypair)
        }
    };

    Ok(key)
}

/// 校验 RSA 位数。
///
/// 2048 是当前的安全下限，低于它的密钥已经不该再生成；
/// 上限 8192 是因为再往上生成要几分钟，用户会以为程序卡死，
/// 而收益微乎其微。
fn validate_rsa_bits(bits: Option<u32>) -> SshResult<usize> {
    let bits = bits.unwrap_or(DEFAULT_RSA_BITS);

    if !(2048..=8192).contains(&bits) {
        return Err(SshError::InvalidInput(format!(
            "RSA 位数必须在 2048-8192 之间，收到 {bits}"
        )));
    }

    Ok(bits as usize)
}

/// 写入私钥文件。
///
/// 权限要在创建时就带上，不能先写再 chmod ——
/// 那之间有个窗口，文件以默认权限（可能组内可读）躺在磁盘上，
/// 私钥内容已经写进去了。
#[cfg(unix)]
fn write_private_key(path: &Path, contents: &[u8]) -> SshResult<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;

    file.write_all(contents)?;
    Ok(())
}

/// 导出和恢复使用同一套解析规则。OpenSSH 无需解锁就能取出公钥，
/// PEM 等格式则复用登录时的解析器，并保留原始私钥文件的加密状态。
pub(super) fn backup_public_key(contents: &str, passphrase: Option<&str>) -> SshResult<String> {
    if contents.is_empty() || contents.len() > MAX_PRIVATE_KEY_BYTES || contents.contains('\0') {
        return Err(SshError::InvalidInput("备份中的私钥无效或过大".into()));
    }
    let key = match PrivateKey::from_openssh(contents) {
        Ok(key) => key,
        Err(_) => russh::keys::decode_secret_key(contents, passphrase.filter(|p| !p.is_empty()))?,
    };
    Ok(key.public_key().to_openssh()?)
}

/// 把配置备份中携带的私钥导入到 `~/.ssh`。
///
/// 文件名完全由本机随机生成，既不会信任备份里的路径，也不会覆盖已有密钥。
/// 同时写出公钥，确保它能立刻出现在 SSH Keys 页面里。
pub(super) fn import_private_key(
    directory: &Path,
    contents: &str,
    passphrase: Option<&str>,
) -> SshResult<PathBuf> {
    let public_openssh = backup_public_key(contents, passphrase)?;

    for _ in 0..10 {
        let label = format!(
            "miraihub-import-{}",
            &crate::ssh::tunnels::random_id()[..16]
        );
        let private_path = directory.join(&label);
        let public_path = directory.join(format!("{label}.pub"));

        match write_private_key(&private_path, contents.as_bytes()) {
            Ok(()) => {
                if let Err(error) = fs::write(&public_path, format!("{public_openssh}\n")) {
                    let _ = fs::remove_file(&private_path);
                    return Err(SshError::Io(error));
                }
                return Ok(private_path);
            }
            Err(SshError::Io(error)) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                continue;
            }
            Err(error) => return Err(error),
        }
    }

    Err(SshError::InvalidInput(
        "无法为导入的私钥生成唯一文件名".into(),
    ))
}

/// Windows 上的 NTFS ACL 与 Unix 权限位模型不同。
/// 文件建在当前用户的 ~/.ssh 下并继承该目录 ACL；不能用 Unix mode 位表达额外限制。
#[cfg(not(unix))]
fn write_private_key(path: &Path, contents: &[u8]) -> SshResult<()> {
    use std::io::Write;

    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    file.write_all(contents)?;
    Ok(())
}

/// 删除密钥对。私钥与同名 .pub 一起删。
pub fn delete_key(key_id: &str) -> SshResult<()> {
    let private_path = PathBuf::from(key_id);

    // 只允许删 ~/.ssh 里的文件：key_id 来自前端，
    // 不校验的话一个构造过的路径就能删掉任意文件
    let dir = ssh_dir()?;
    let canonical_dir = dir.canonicalize().map_err(SshError::Io)?;
    let canonical_key = private_path
        .canonicalize()
        .map_err(|_| SshError::KeyNotFound(key_id.to_owned()))?;

    if !canonical_key.starts_with(&canonical_dir) {
        return Err(SshError::InvalidInput(format!(
            "拒绝删除 ~/.ssh 之外的文件：{key_id}"
        )));
    }

    if !canonical_key.is_file() {
        return Err(SshError::KeyNotFound(key_id.to_owned()));
    }

    let public_path = canonical_key.with_file_name(format!(
        "{}.pub",
        canonical_key
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
    ));

    fs::remove_file(&canonical_key)?;

    // 公钥可能已经不在了，删不掉不算错
    if public_path.exists() {
        let _ = fs::remove_file(&public_path);
    }

    Ok(())
}

/// 校验密钥名：必须是纯文件名，不能借此写到 ~/.ssh 之外。
fn validate_label(label: &str) -> SshResult<()> {
    if label.trim().is_empty() {
        return Err(SshError::InvalidInput("密钥名不能为空".into()));
    }

    if label.contains('/') || label.contains('\\') || label.contains("..") {
        return Err(SshError::InvalidInput(
            "密钥名不能包含路径分隔符或 ..".into(),
        ));
    }

    if label.ends_with(".pub") {
        return Err(SshError::InvalidInput(
            "密钥名不能以 .pub 结尾，公钥会自动生成".into(),
        ));
    }

    Ok(())
}

/// 默认公钥注释：`user@hostname`，与 ssh-keygen 的习惯一致。
fn default_comment() -> String {
    let user = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "user".to_owned());

    let host = hostname_or_default();

    format!("{user}@{host}")
}

fn hostname_or_default() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "miraihub".to_owned())
}

/// 把 ~/.ssh 目录权限收成 0700。
///
/// Windows 上 NTFS ACL 与 Unix 权限位模型不同，故只在 Unix 上处理。
#[cfg(unix)]
fn restrict_dir_permissions(path: &Path) -> SshResult<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

#[cfg(not(unix))]
fn restrict_dir_permissions(_path: &Path) -> SshResult<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_supports_encrypted_pem_and_locked_openssh_keys() {
        let mut rng = rand::thread_rng();
        let key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        let expected = key.public_key().to_openssh().unwrap();
        let mut pem = Vec::new();
        russh::keys::encode_pkcs8_pem_encrypted(&key, b"test-phrase", 1000, &mut pem).unwrap();
        let pem = String::from_utf8(pem).unwrap();
        let directory = tempfile::tempdir().unwrap();
        let path = import_private_key(directory.path(), &pem, Some("test-phrase")).unwrap();
        let restored = russh::keys::load_secret_key(&path, Some("test-phrase")).unwrap();
        assert_eq!(restored.public_key().to_openssh().unwrap(), expected);
        assert_eq!(fs::read_to_string(&path).unwrap(), pem);
        assert_eq!(
            fs::read_to_string(path.with_extension("pub"))
                .unwrap()
                .trim(),
            expected
        );
        assert!(backup_public_key(&pem, Some("wrong")).is_err());
        let locked = key.encrypt(&mut rng, "test-phrase").unwrap();
        let openssh = locked
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .unwrap();
        assert_eq!(backup_public_key(&openssh, None).unwrap(), expected);
    }

    #[test]
    fn rejects_path_traversal_in_label() {
        assert!(validate_label("../evil").is_err());
        assert!(validate_label("sub/key").is_err());
        assert!(validate_label("key.pub").is_err());
        assert!(validate_label("  ").is_err());
    }

    #[test]
    fn accepts_normal_label() {
        assert!(validate_label("id_ed25519").is_ok());
        assert!(validate_label("deploy_rsa").is_ok());
    }

    #[test]
    fn rejects_weak_and_absurd_rsa_sizes() {
        assert!(validate_rsa_bits(Some(1024)).is_err());
        assert!(validate_rsa_bits(Some(16384)).is_err());
    }

    #[test]
    fn accepts_standard_rsa_sizes() {
        assert_eq!(validate_rsa_bits(Some(2048)).unwrap(), 2048);
        assert_eq!(validate_rsa_bits(Some(4096)).unwrap(), 4096);
        // 不传时用默认值，而不是报错
        assert_eq!(validate_rsa_bits(None).unwrap(), DEFAULT_RSA_BITS as usize);
    }

    #[test]
    fn generates_every_supported_key_kind() {
        let cases = [
            (SshKeyKind::Ed25519, None),
            (SshKeyKind::Ecdsa, None),
            (SshKeyKind::Rsa, Some(2048)),
        ];

        for (kind, bits) in cases {
            let request = GenerateKeyRequest {
                label: "test_key".into(),
                kind,
                bits,
                comment: None,
                passphrase: None,
            };

            assert!(generate_private_key(&request).is_ok());
        }
    }
}

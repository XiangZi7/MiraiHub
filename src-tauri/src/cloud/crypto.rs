//! 连接快照格式 MHCS1。版本固定了密钥派生参数、随机数长度及认证加密算法。
use crate::error::{AppError, AppResult};
use aes_gcm::{
    aead::{Aead, Payload},
    Aes256Gcm, KeyInit, Nonce,
};
use argon2::{Algorithm, Argon2, Params, Version};
use rand::{rngs::OsRng, RngCore};
use sha2::{Digest, Sha256};

pub(super) const MAX_BYTES: usize = 8 * 1024 * 1024;
const HEADER: &[u8] = b"MHCS1";
const NONCE_BYTES: usize = 12;
const OVERHEAD: usize = HEADER.len() + NONCE_BYTES + 16;

/// 用独立用途标识和账号 UUID 生成盐；同一账号在不同设备登录时可还原相同密钥。
pub(super) fn derive_key(password: &str, id: &str) -> AppResult<[u8; 32]> {
    let user = uuid::Uuid::parse_str(id).map_err(|_| AppError::network("服务器返回了无效账号"))?;
    let salt = Sha256::new()
        .chain_update(b"MiraiHub connection sync MHCS1")
        .chain_update(user.as_bytes())
        .finalize();
    let mut key = [0; 32];
    let params = Params::new(65536, 3, 2, Some(32))
        .map_err(|_| AppError::internal("连接同步密钥参数无效"))?;
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), &salt, &mut key)
        .map_err(|_| AppError::internal("连接同步密钥派生失败"))?;
    Ok(key)
}

/// 每次上传生成新随机数，将格式头纳入认证并预留认证标签的空间。
pub(super) fn encrypt(key: &[u8; 32], content: &str) -> AppResult<Vec<u8>> {
    if content.is_empty() || content.len() > MAX_BYTES - OVERHEAD {
        return Err(AppError::invalid_input("连接快照为空或超过 8 MiB 限制"));
    }
    let mut nonce = [0; NONCE_BYTES];
    OsRng.fill_bytes(&mut nonce);
    let encrypted = Aes256Gcm::new(key.into())
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: content.as_bytes(),
                aad: HEADER,
            },
        )
        .map_err(|_| AppError::internal("无法加密连接快照"))?;
    Ok([HEADER, nonce.as_slice(), &encrypted].concat())
}

/// 下载后先验证版本及完整性；只把通过校验的明文交给前端校验连接结构。
pub(super) fn decrypt(key: &[u8; 32], bytes: &[u8]) -> AppResult<String> {
    if bytes.len() <= OVERHEAD || bytes.len() > MAX_BYTES || !bytes.starts_with(HEADER) {
        return Err(AppError::invalid_input("云端连接快照格式无效"));
    }
    let (nonce, ciphertext) = bytes[HEADER.len()..].split_at(NONCE_BYTES);
    let plain = Aes256Gcm::new(key.into())
        .decrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: ciphertext,
                aad: HEADER,
            },
        )
        .map_err(|_| AppError::invalid_input("无法解密云端连接，请核对账号密码和快照完整性"))?;
    String::from_utf8(plain).map_err(|_| AppError::invalid_input("云端连接快照编码无效"))
}

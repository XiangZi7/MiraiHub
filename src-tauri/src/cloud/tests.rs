use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

/// 使用虚构身份构造本机测试文件，不读写桌面程序的真实会话。
fn example_session() -> Session {
    Session {
        account: Account {
            server: "http://127.0.0.1:8000".into(),
            user: User {
                id: "8044971e-c5bb-4ad9-9c64-b82108030a52".into(),
                username: "synthetic_test".into(),
            },
            expires_at: chrono::Utc::now().timestamp() + 3600,
        },
        token: "secret_token".repeat(3),
        key: [72; 32],
    }
}

/// 不允许 HTTP 远程服务、嵌入凭据或可绕过强比较的版本头。
#[test]
fn rejects_unsafe_endpoints_and_weak_versions() {
    use transport::{server_url, valid_etag};
    assert_eq!(
        server_url(" https://example.test/hub/ ").unwrap(),
        "https://example.test/hub"
    );
    assert!(server_url("http://127.0.0.1:8000/").is_ok());
    assert!(server_url("http://[::1]:8000").is_ok());
    for value in [
        "http://example.test",
        "http://localhost.example.test",
        "https://user:password@example.test",
        "https://example.test?token=123",
        "https://example.test#fragment",
        "file:///test",
    ] {
        assert!(server_url(value).is_err());
    }
    let etag = format!("\"{}\"", "5d".repeat(32));
    assert!(valid_etag(&etag).is_ok());
    for value in [
        "*",
        "\"abc\"",
        &etag.to_uppercase(),
        &format!("W/{etag}"),
        &format!("{etag}, {etag}"),
    ] {
        assert!(valid_etag(value).is_err());
    }
}

/// 相同账号跨设备可解密；错用另一账号、篡改、截断、超限都必须失败。
#[test]
fn encrypted_snapshots_bind_user_and_authenticate_content() -> AppResult<()> {
    let id = example_session().account.user.id;
    let key = crypto::derive_key("  test 密码  ", &id)?;
    let other = crypto::derive_key("  test 密码  ", "9f31dab4-5118-49bd-bb72-57827b0dd3f3")?;
    let plain = r#"{"kind":"ssh","password":"synthetic_only"}"#;
    let mut bytes = crypto::encrypt(&key, plain)?;
    assert!(bytes.starts_with(b"MHCS1"));
    assert_ne!(bytes, crypto::encrypt(&key, plain)?);
    assert_eq!(
        crypto::decrypt(&crypto::derive_key("  test 密码  ", &id)?, &bytes)?,
        plain
    );
    assert!(crypto::decrypt(&other, &bytes).is_err());
    assert!(crypto::decrypt(&key, &bytes[..31]).is_err());
    assert!(crypto::encrypt(&key, &"a".repeat(crypto::MAX_BYTES)).is_err());
    bytes[17] ^= 1;
    assert!(crypto::decrypt(&key, &bytes).is_err());
    Ok(())
}

/// 桌面端可见的会话数据只包含账号、服务器和超时信息。
#[test]
fn public_session_has_no_secret_fields() {
    let session = example_session();
    let public = serde_json::to_value(&session.account).unwrap();
    assert_eq!(
        public,
        serde_json::json!({
            "server": session.account.server,
            "user": {"id": session.account.user.id, "username": session.account.user.username},
            "expiresAt": session.account.expires_at,
        })
    );
}

/// 上传前就拒绝无效编码、超限内容及尺寸不符的图片。
#[tokio::test]
async fn rejects_invalid_avatars_before_sending() {
    let session = example_session();
    for png in [
        "not base64".to_string(),
        "A".repeat(384 * 1024 / 3 * 4 + 4),
        STANDARD.encode(include_bytes!("../../icons/32x32.png")),
    ] {
        let error = session.avatar(AvatarAction::Upload(png)).await.unwrap_err();
        assert!(matches!(error.kind, ErrorKind::InvalidInput));
    }
}

/// 在 Windows 临时目录里实测 DPAPI 重启恢复与会话失效，避免其他平台测试触发钥匙串提示。
#[cfg(windows)]
#[tokio::test]
async fn protected_session_survives_restart_and_clears_only_on_auth_failure() -> AppResult<()> {
    let dir = tempfile::tempdir()?;
    let file = dir.path().join("session.bin");
    let mut session = example_session();
    save(&file, &session)?;
    let bytes = std::fs::read(&file)?;
    assert!(!bytes
        .windows(session.token.len())
        .any(|window| window == session.token.as_bytes()));
    let restored = load(&file).await?.unwrap();
    assert_eq!(restored.token, session.token);
    assert_eq!(restored.key, session.key);
    let wrong = with_session(&file, "another-user", |_| async { Ok(()) }).await;
    assert!(matches!(wrong.unwrap_err().kind, ErrorKind::Auth));
    let id = &session.account.user.id;
    assert!(avatar_session(&file, "https://other.example", id)
        .await
        .is_err());
    assert!(avatar_session(&file, &session.account.server, "other")
        .await
        .is_err());
    assert!(avatar_session(&file, &session.account.server, id)
        .await
        .is_ok());
    for kind in [ErrorKind::Network, ErrorKind::Conflict, ErrorKind::Auth] {
        let result = with_session(&file, id, |_| async {
            Err::<(), _>(AppError::new(kind, "测试"))
        })
        .await;
        assert!(result.is_err());
        assert_eq!(file.exists(), !matches!(kind, ErrorKind::Auth));
    }
    session.account.expires_at = 0;
    save(&file, &session)?;
    assert!(load(&file).await?.is_none());
    assert!(!file.exists());
    Ok(())
}

/// 旧版 XieMemon 的普通 404 不能被当作新设备的空快照，不得尝试首次上传。
#[tokio::test]
async fn distinguishes_missing_route_from_empty_snapshot() -> AppResult<()> {
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::TcpListener,
    };

    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let mut session = example_session();
    session.account.server = format!("http://{}/sync", listener.local_addr()?);
    let server = tokio::spawn(async move {
        for marker in ["", "X-MiraiHub-Sync: 1\r\n"] {
            let (socket, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(socket);
            let mut request_line = String::new();
            reader.read_line(&mut request_line).await.unwrap();
            assert_eq!(
                request_line,
                "HEAD /sync/api/v1/miraihub/connections HTTP/1.1\r\n"
            );
            let mut line = String::new();
            while reader.read_line(&mut line).await.unwrap() > 0 && line != "\r\n" {
                line.clear();
            }
            let reply = format!(
                "HTTP/1.1 404 Not Found\r\n{marker}Content-Length: 0\r\nConnection: close\r\n\r\n"
            );
            reader.get_mut().write_all(reply.as_bytes()).await.unwrap();
        }
    });
    assert!(matches!(
        session.head().await.unwrap_err().kind,
        ErrorKind::Network
    ));
    assert!(session.head().await?.is_none());
    server.await.unwrap();
    Ok(())
}

/// 显式指定允许注册的临时测试服务，验证加密上传、独立设备登录和退出撤销。
#[tokio::test]
#[ignore = "需要允许注册的本机临时服务 MIRAIHUB_TEST_SERVER"]
async fn fastapi_session_and_encrypted_snapshot_round_trip() -> AppResult<()> {
    let server = transport::server_url(&std::env::var("MIRAIHUB_TEST_SERVER").unwrap())?;
    assert!(server.starts_with("http://127.0.0.1:"));
    let username = format!("test_{:016x}", rand::random::<u64>());
    let password = format!("测试 {:032x} ", rand::random::<u128>());
    let login = async |register| {
        let result = transport::sign_in(&server, &username, &password, register).await?;
        Ok::<_, AppError>(Session {
            key: crypto::derive_key(&password, &result.user.id)?,
            token: result.token,
            account: Account {
                server: server.clone(),
                user: result.user,
                expires_at: result.expires_at,
            },
        })
    };
    let session = login(true).await?;
    assert!(session.head().await?.is_none());
    let sample = r#"{"connections":[{"kind":"docker","name":"测试"}]}"#;
    let first = session.upload(None, sample).await?;
    let other = login(false).await?;
    // 两个独立会话通过 XieMemon 账号头像接口共享图片，连接快照版本保持不变。
    assert!(session.avatar(AvatarAction::Read).await?.is_none());
    let png = STANDARD.encode(include_bytes!("../../icons/128x128@2x.png"));
    let saved = session.avatar(AvatarAction::Upload(png)).await?;
    assert!(saved.is_some());
    assert_eq!(other.avatar(AvatarAction::Read).await?, saved);
    assert!(other.avatar(AvatarAction::Remove).await?.is_none());
    assert!(session.avatar(AvatarAction::Read).await?.is_none());
    assert_eq!(other.head().await?.as_deref(), Some(first.as_str()));
    assert_eq!(other.download(&first).await?, sample);
    let second = other.upload(Some(&first), sample).await?;
    assert_ne!(second, first);
    assert!(matches!(
        session.upload(None, sample).await.unwrap_err().kind,
        ErrorKind::Conflict
    ));
    assert!(matches!(
        session.upload(Some(&first), sample).await.unwrap_err().kind,
        ErrorKind::Conflict
    ));
    assert!(matches!(
        session.download(&first).await.unwrap_err().kind,
        ErrorKind::Conflict
    ));
    transport::revoke(&server, &session.token).await?;
    assert!(matches!(
        session.head().await.unwrap_err().kind,
        ErrorKind::Auth
    ));
    assert_eq!(other.download(&second).await?, sample);
    transport::revoke(&server, &other.token).await?;
    Ok(())
}

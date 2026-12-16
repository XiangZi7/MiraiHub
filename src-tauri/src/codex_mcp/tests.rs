use super::*;
use crate::db::{manager::DatabasePool, models::DatabaseConfig};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use tauri::test::{mock_builder, mock_context, noop_assets};

/// 在提供 curl 的本机上用生成的命令直接请求测试监听器，不读取或修改 Codex 配置。
async fn run_prompt_command(command: &str) -> Value {
    #[cfg(windows)]
    let mut shell = {
        let mut process = tokio::process::Command::new("powershell.exe");
        process.args(["-NoProfile", "-NonInteractive", "-Command"]);
        process
    };
    #[cfg(not(windows))]
    let mut shell = {
        let mut process = tokio::process::Command::new("sh");
        process.arg("-c");
        process
    };
    let result = shell.arg(command).output().await.unwrap();
    assert!(result.status.success(), "本机命令调用失败");
    serde_json::from_slice(&result.stdout).expect("MCP 响应应为 JSON")
}

/// 主窗口可以管理整机权限，但不能借公开 ID 取出目录或数据库配置。
#[test]
fn tab_access_only_manages_machine_grants() {
    let mut registry = Registry::default();
    for root in ["/", "//", "", "/srv"] {
        let grant = Grant {
            id: root.into(),
            target: Target::Ssh {
                session_id: "sample".into(),
                root: root.into(),
            },
            permissions: Permissions {
                read: true,
                ..Default::default()
            },
            revision: 0,
        };
        let path = grant.definition("ssh_read")["inputSchema"]["properties"]["path"]["description"]
            .clone();
        assert_eq!(path.as_str().unwrap().contains("Absolute"), root == "/");
        registry.entries.push(Entry {
            grant,
            token: "test".into(),
            ticket: None,
        });
        assert_eq!(registry.check_access("main", root).is_ok(), root == "/");
        assert!(registry.check_access("editor", root).is_err());
        assert!(registry.check_access("settings", root).is_ok());
    }
}

/// 每项权限只出现同一类目标的对应工具，未授权的写入不能通过手工构造工具名执行。
#[test]
fn permissions_are_independent() {
    for mask in 0..16 {
        let permissions = Permissions {
            read: mask & 1 != 0,
            create: mask & 2 != 0,
            update: mask & 4 != 0,
            delete: mask & 8 != 0,
        };
        let mut grant = Grant {
            id: "sample".into(),
            revision: 0,
            target: Target::Ssh {
                session_id: "s".into(),
                root: "/example".into(),
            },
            permissions,
        };
        for kind in ["ssh", "db"] {
            let names = grant.allowed().collect::<Vec<_>>();
            for (bit, suffix) in ["read", "create", "update", "delete"].iter().enumerate() {
                let name = format!("{kind}_{suffix}");
                assert_eq!(names.contains(&name.as_str()), mask & (1 << bit) != 0);
            }
            assert_eq!(
                names.contains(&"ssh_list"),
                kind == "ssh" && permissions.read
            );
            for name in names {
                assert!(name.starts_with(kind));
                assert_eq!(
                    grant.definition(name)["inputSchema"]["additionalProperties"],
                    false
                );
            }
            grant.target = Target::Database {
                session_id: "d".into(),
                database: "main".into(),
                schema: "main".into(),
                table: "items".into(),
            };
        }
    }
}

/// 真实 HTTP 客户端与临时 SQLite 验证授权、权限变动、撤销与会话关闭，不读写用户数据。
#[tokio::test]
async fn loopback_scopes_each_token_and_rechecks_every_call() {
    let app = mock_builder()
        .manage(Service::default())
        .manage(DatabaseManager::new())
        .build(mock_context(noop_assets()))
        .unwrap();
    let app = app.handle();
    let service = app.state::<Service>();
    assert!(service.0.lock().await.listener.is_none());
    let manager = app.state::<DatabaseManager>();
    let folder = tempfile::tempdir().unwrap();
    let config: DatabaseConfig = serde_json::from_value(json!({
        "kind":"sqlite","host":folder.path().join("db.sqlite"),"port":0,"username":""
    }))
    .unwrap();
    let session_id = manager.connect(config).await.unwrap().session_id;
    let DatabasePool::Sqlite(pool) = manager.pool(&session_id).await.unwrap() else {
        unreachable!()
    };
    sqlx::raw_sql("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE other(id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1, 'one');")
        .execute(&pool).await.unwrap();
    let table = |name: &str| Target::Database {
        session_id: session_id.clone(),
        database: "main".into(),
        schema: "main".into(),
        table: name.into(),
    };
    assert!(service
        .grant(app, table("items"), Permissions::default(), None)
        .await
        .is_err());
    assert!(service.0.lock().await.listener.is_none());
    let read = Permissions {
        read: true,
        ..Default::default()
    };
    let grant = service
        .grant(app, table("items"), read, None)
        .await
        .unwrap();
    let second = service
        .grant(app, table("other"), read, None)
        .await
        .unwrap();
    let (url, token, token2) = {
        let registry = service.0.lock().await;
        assert!(registry.check_access("main", &grant.id).is_err());
        assert!(registry.check_access("settings", &grant.id).is_ok());
        let config = registry.config(&grant.id).unwrap();
        let url = format!(
            "http://127.0.0.1:{}/mcp",
            registry.listener.as_ref().unwrap().port
        );
        let token = registry.entries[0].token.clone();
        assert!(grant.id.starts_with("miraihub_db_"));
        assert!(config.starts_with(&format!("[mcp_servers.{}]\n", grant.id)));
        assert!(registry.authenticate(grant.id.as_bytes()).is_none());
        assert!(config.contains(&url) && config.contains(&token));
        assert!(!serde_json::to_string(&grant).unwrap().contains(&token));
        (url, token, registry.entries[1].token.clone())
    };
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = Client::builder().no_proxy().build().unwrap();
    let post = |token: &str, method: &str, params: Value| {
        client
            .post(&url)
            .bearer_auth(token)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))
    };
    let list = || post(&token, "tools/list", json!({}));
    let cache = folder.path().join("MCP user's cache");
    assert!(service
        .prompt(app, "main", &grant.id, &cache)
        .await
        .is_err());
    assert!(!cache.exists());
    let prompt = serde_json::to_value(
        service
            .prompt(app, "settings", &grant.id, &cache)
            .await
            .unwrap(),
    )
    .unwrap();
    let header_path = std::fs::read_dir(&cache)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let header = std::fs::read_to_string(&header_path).unwrap();
    let ticket = header
        .trim()
        .strip_prefix("Authorization: Bearer ")
        .unwrap();
    assert!(ticket != token && ticket != token2 && ticket != grant.id);
    assert!(!prompt.to_string().contains(&token) && !prompt.to_string().contains(ticket));
    assert_eq!(prompt["grant"]["target"]["table"], "items");
    assert_eq!(prompt["minutes"], 60);
    assert!(prompt["address"].as_str().unwrap().ends_with("db.sqlite"));
    assert!(prompt["command"].as_str().unwrap().contains(&url));
    let direct: Value = post(ticket, "tools/list", json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(direct["result"]["tools"][0]["name"], "db_read");
    assert_eq!(direct["result"]["tools"].as_array().unwrap().len(), 1);
    let denied: Value = post(
        ticket,
        "tools/call",
        json!({"name":"db_delete","arguments":{"key":{"id":1}}}),
    )
    .send()
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(denied["result"]["isError"], true);
    // 精简 CI 镜像不依赖外部工具，开发机另行验证复制出来的实际 shell 命令。
    if std::env::var_os("MIRAIHUB_TEST_CURL").is_some() {
        let command = prompt["command"].as_str().unwrap();
        assert_eq!(run_prompt_command(command).await, direct);
        let call = command.replace(
            r#""method":"tools/list""#,
            r#""method":"tools/call","params":{"name":"db_read","arguments":{"limit":1}}"#,
        );
        assert!(
            run_prompt_command(&call).await["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("one")
        );
    }
    assert_eq!(
        post("invalid", "tools/list", json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        list()
            .header("origin", "https://example.test")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        list()
            .header("host", "example.test")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        list()
            .header("mcp-protocol-version", "invalid")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client.get(&url).send().await.unwrap().status(),
        StatusCode::METHOD_NOT_ALLOWED
    );
    let init: Value = post(
        &token,
        "initialize",
        json!({"protocolVersion":"2025-06-18"}),
    )
    .send()
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    let notification = json!({"jsonrpc":"2.0","method":"notifications/initialized"});
    assert_eq!(
        client
            .post(&url)
            .bearer_auth(&token)
            .json(&notification)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::ACCEPTED
    );
    let tools: Value = list().send().await.unwrap().json().await.unwrap();
    assert_eq!(tools["result"]["tools"].as_array().unwrap().len(), 1);
    assert_eq!(tools["result"]["tools"][0]["name"], "db_read");
    let call = async |name: &str, args: Value| -> Value {
        let v: Value = post(&token, "tools/call", json!({"name":name,"arguments":args}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        v["result"].clone()
    };
    let row = json!({"values":{"id":2,"name":"two"}});
    assert_eq!(call("db_create", row.clone()).await["isError"], true);
    assert_eq!(
        call("db_delete", json!({"key":{"id":1}})).await["isError"],
        true
    );
    assert_eq!(call("ssh_read", json!({"path":"x"})).await["isError"], true);
    assert_eq!(
        call("db_read", json!({"table":"other"})).await["isError"],
        true
    );
    assert!(call("db_read", json!({})).await["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("one"));
    let only_create = Permissions {
        create: true,
        ..Default::default()
    };
    assert!(service
        .grant(app, table("items"), only_create, None)
        .await
        .is_err());
    assert!(service
        .grant(app, table("items"), only_create, Some(&second.id))
        .await
        .is_err());
    let changed = service
        .grant(app, table("items"), only_create, Some(&grant.id))
        .await
        .unwrap();
    assert_eq!(grant.id, changed.id);
    assert!(!header_path.exists());
    assert_eq!(
        post(ticket, "tools/list", json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(call("db_read", json!({})).await["isError"], true);
    assert_eq!(
        call("db_create", row).await["content"][0]["text"],
        "{\"affectedRows\":1}"
    );
    let other: Value = post(
        &token2,
        "tools/call",
        json!({"name":"db_read","arguments":{}}),
    )
    .send()
    .await
    .unwrap()
    .json()
    .await
    .unwrap();
    assert!(!other["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("two"));
    service
        .prompt(app, "settings", &grant.id, &cache)
        .await
        .unwrap();
    assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 1);
    service.0.lock().await.remove(&grant.id);
    assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 0);
    assert!(service
        .grant(app, table("items"), read, Some(&grant.id))
        .await
        .is_err());
    assert_eq!(
        list().send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert!(service.0.lock().await.config(&second.id).is_ok());
    manager.disconnect(&session_id).await.unwrap();
    assert!(service.authorize(app, token2.as_bytes()).await.is_none());
    service.prune(app).await;
    assert!(service.0.lock().await.listener.is_none());
}

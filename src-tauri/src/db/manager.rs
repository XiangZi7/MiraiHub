//! 数据库会话注册表与连接池生命周期。
//!
//! 会话除了连接池还保存原始配置：切换活动库需要用新的 database 重建池，
//! 而池本身没法改这个参数。正在执行的查询单独登记在 `running` 里，
//! 取消时另开一条连接向服务端发 `pg_cancel_backend` / `KILL QUERY`。

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use sqlx::mysql::{MySqlConnectOptions, MySqlPool, MySqlPoolOptions, MySqlSslMode};
use sqlx::pool::PoolConnection;
use sqlx::postgres::{PgConnectOptions, PgPool, PgPoolOptions, PgSslMode};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePool, SqlitePoolOptions};
use sqlx::{MySql, Postgres, Row, Sqlite};
use tokio::sync::{Notify, RwLock};

use super::error::{DatabaseError, DatabaseResult};
use super::guard::{self, GuardPolicy, Risk};
use super::models::{DatabaseConfig, DatabaseKind, DatabaseSession, DatabaseSslMode};
use super::tunnel::DatabaseTunnel;

/// 空闲连接保留时长：远端（尤其经 NAT/SSH）常会静默掐掉长时间不动的连接。
const POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// 连接最长寿命，定期换新以避开服务端 wait_timeout 与负载均衡的连接回收。
const POOL_MAX_LIFETIME: Duration = Duration::from_secs(30 * 60);
/// 元数据小池的连接数：对象树、补全与表结构读取不和用户查询抢连接。
const META_POOL_CONNECTIONS: u32 = 2;

#[derive(Clone)]
pub(crate) enum DatabasePool {
    Mysql(MySqlPool),
    Postgresql(PgPool),
    Sqlite(SqlitePool),
}

/// 从池里取出的独占连接。查询固定跑在它上面，这样拿到的
/// backend id 与执行查询的确实是同一条连接。
pub(crate) enum DatabaseConnection {
    Mysql(PoolConnection<MySql>),
    Postgresql(PoolConnection<Postgres>),
    Sqlite(PoolConnection<Sqlite>),
}

impl DatabasePool {
    pub(crate) fn kind(&self) -> DatabaseKind {
        match self {
            Self::Mysql(_) => DatabaseKind::Mysql,
            Self::Postgresql(_) => DatabaseKind::Postgresql,
            Self::Sqlite(_) => DatabaseKind::Sqlite,
        }
    }

    /// 会话和 MCP 独立连接共用驱动配置、只读选项及连接超时。
    pub(super) async fn connect(config: &DatabaseConfig) -> DatabaseResult<Self> {
        validate_config(config)?;

        let timeout_secs = config.timeout_secs.max(1);
        let endpoint = config.endpoint();
        let connect = async {
            match config.kind {
                DatabaseKind::Mysql => connect_mysql(config).await.map(Self::Mysql),
                DatabaseKind::Postgresql => connect_postgresql(config).await.map(Self::Postgresql),
                DatabaseKind::Sqlite => connect_sqlite(config).await.map(Self::Sqlite),
            }
        };

        tokio::time::timeout(Duration::from_secs(timeout_secs), connect)
            .await
            .map_err(|_| DatabaseError::Timeout {
                endpoint: endpoint.clone(),
                secs: timeout_secs,
            })?
            .map_err(|source| DatabaseError::Connect { endpoint, source })
    }

    pub(crate) async fn acquire(&self) -> DatabaseResult<DatabaseConnection> {
        match self {
            Self::Mysql(pool) => pool
                .acquire()
                .await
                .map(DatabaseConnection::Mysql)
                .map_err(DatabaseError::Query),
            Self::Postgresql(pool) => pool
                .acquire()
                .await
                .map(DatabaseConnection::Postgresql)
                .map_err(DatabaseError::Query),
            Self::Sqlite(pool) => pool
                .acquire()
                .await
                .map(DatabaseConnection::Sqlite)
                .map_err(DatabaseError::Query),
        }
    }

    pub(crate) async fn close(&self) {
        match self {
            Self::Mysql(pool) => pool.close().await,
            Self::Postgresql(pool) => pool.close().await,
            Self::Sqlite(pool) => pool.close().await,
        }
    }

    /// 向服务端请求中断指定连接上正在跑的语句。
    async fn cancel_backend(&self, backend_id: i64) -> DatabaseResult<()> {
        match self {
            // MySQL 的 KILL 不接受占位符；id 来自服务端自身的 CONNECTION_ID()，拼接安全。
            Self::Mysql(pool) => {
                // TiDB 旧版的普通 KILL 是空操作，必须显式写 KILL TIDB。
                let version: String = sqlx::query_scalar("SELECT VERSION()")
                    .fetch_one(pool)
                    .await
                    .unwrap_or_default();
                let command = if super::sql::is_tidb_version(&version) {
                    "KILL TIDB QUERY"
                } else {
                    "KILL QUERY"
                };
                sqlx::query(&format!("{command} {backend_id}"))
                    .execute(pool)
                    .await
                    .map(|_| ())
            }
            Self::Postgresql(pool) => sqlx::query("SELECT pg_cancel_backend($1)")
                .bind(backend_id as i32)
                .execute(pool)
                .await
                .map(|_| ()),
            // SQLite 是进程内库，没有服务端可中断；本地取消信号会让等待中的 future 返回。
            Self::Sqlite(_) => Ok(()),
        }
        .map_err(DatabaseError::Query)?;

        Ok(())
    }
}

impl DatabaseConnection {
    /// 当前连接在服务端的标识，取消查询时用它定位目标。
    pub(crate) async fn backend_id(&mut self) -> DatabaseResult<i64> {
        match self {
            Self::Mysql(conn) => sqlx::query("SELECT CONNECTION_ID()")
                .fetch_one(&mut **conn)
                .await
                .and_then(|row| row.try_get::<u64, _>(0).map(|id| id as i64)),
            Self::Postgresql(conn) => sqlx::query("SELECT pg_backend_pid()")
                .fetch_one(&mut **conn)
                .await
                .and_then(|row| row.try_get::<i32, _>(0).map(i64::from)),
            Self::Sqlite(_) => Ok(0),
        }
        .map_err(DatabaseError::Query)
    }
}

/// 正在执行的查询。取消分两路：服务端中断语句，本地信号唤醒等待中的 future。
#[derive(Clone)]
pub(crate) struct RunningQuery {
    pub backend_id: i64,
    pub cancelled: Arc<AtomicBool>,
    pub notify: Arc<Notify>,
}

impl RunningQuery {
    fn new(backend_id: i64) -> Self {
        Self {
            backend_id,
            cancelled: Arc::new(AtomicBool::new(false)),
            notify: Arc::new(Notify::new()),
        }
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    pub(crate) async fn wait_cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        self.notify.notified().await;
    }
}

struct SessionEntry {
    revision: u64,
    pool: DatabasePool,
    /// 元数据专用小池，首次使用时创建；SQLite 直接复用主池。
    meta: Option<DatabasePool>,
    config: DatabaseConfig,
    /// 当前活动库。MySQL 允许为空（未选库）。
    database: String,
    server_version: String,
}

impl SessionEntry {
    /// 仅向桌面窗口返回会话概要，不暴露密码、隧道配置或连接池。
    fn summary(&self, id: &str) -> DatabaseSession {
        DatabaseSession {
            session_id: id.to_owned(),
            kind: self.config.kind,
            endpoint: self.config.endpoint(),
            database: self.database.clone(),
            server_version: self.server_version.clone(),
            environment: self.config.environment,
            read_only: self.config.read_only,
        }
    }
}

async fn connect_mysql(config: &DatabaseConfig) -> Result<MySqlPool, sqlx::Error> {
    let mut options = MySqlConnectOptions::new()
        .host(&config.host)
        .port(config.port)
        .username(&config.username)
        .password(&config.password)
        .ssl_mode(mysql_ssl_mode(config.ssl_mode));

    if !config.database.trim().is_empty() {
        options = options.database(config.database.trim());
    }
    if !config.ca_certificate.trim().is_empty() {
        options = options.ssl_ca(Path::new(config.ca_certificate.trim()));
    }
    if !config.client_certificate.trim().is_empty() {
        options = options.ssl_client_cert(Path::new(config.client_certificate.trim()));
    }
    if !config.client_key.trim().is_empty() {
        options = options.ssl_client_key(Path::new(config.client_key.trim()));
    }

    // 只读模式的服务端兜底：每条新连接都开启只读事务。
    let read_only = config.read_only;
    MySqlPoolOptions::new()
        // 至少留一条额外连接给取消查询命令，避免执行连接占满池后无法发 KILL。
        .max_connections(config.max_connections.clamp(2, 50))
        .min_connections(1)
        .acquire_timeout(Duration::from_secs(config.timeout_secs.max(1)))
        .idle_timeout(POOL_IDLE_TIMEOUT)
        .max_lifetime(POOL_MAX_LIFETIME)
        .test_before_acquire(true)
        .after_connect(move |conn, _meta| {
            Box::pin(async move {
                if read_only {
                    // TiDB 默认把这条语句当 noop 函数报错，只能依靠应用层的 guard 拦截。
                    let version: String = sqlx::query_scalar("SELECT VERSION()")
                        .fetch_one(&mut *conn)
                        .await?;
                    if !super::sql::is_tidb_version(&version) {
                        sqlx::query("SET SESSION TRANSACTION READ ONLY")
                            .execute(&mut *conn)
                            .await?;
                    }
                }
                Ok(())
            })
        })
        .connect_with(options)
        .await
}

async fn connect_postgresql(config: &DatabaseConfig) -> Result<PgPool, sqlx::Error> {
    let mut options = PgConnectOptions::new_without_pgpass()
        .host(&config.host)
        .port(config.port)
        .username(&config.username)
        .password(&config.password)
        .application_name("MiraiHub")
        .ssl_mode(postgresql_ssl_mode(config.ssl_mode));
    if config.read_only {
        options = options.options([("default_transaction_read_only", "on")]);
    }

    if !config.database.trim().is_empty() {
        options = options.database(config.database.trim());
    }
    if !config.ca_certificate.trim().is_empty() {
        options = options.ssl_root_cert(Path::new(config.ca_certificate.trim()));
    }
    if !config.client_certificate.trim().is_empty() {
        options = options.ssl_client_cert(Path::new(config.client_certificate.trim()));
    }
    if !config.client_key.trim().is_empty() {
        options = options.ssl_client_key(Path::new(config.client_key.trim()));
    }

    PgPoolOptions::new()
        .max_connections(config.max_connections.clamp(2, 50))
        .min_connections(1)
        .acquire_timeout(Duration::from_secs(config.timeout_secs.max(1)))
        .idle_timeout(POOL_IDLE_TIMEOUT)
        .max_lifetime(POOL_MAX_LIFETIME)
        .test_before_acquire(true)
        .connect_with(options)
        .await
}

/// 打开本地 SQLite 文件；文件不存在时创建，开启外键约束。
async fn connect_sqlite(config: &DatabaseConfig) -> Result<SqlitePool, sqlx::Error> {
    let options = SqliteConnectOptions::new()
        .filename(config.host.trim())
        .create_if_missing(!config.read_only)
        .read_only(config.read_only)
        .foreign_keys(true);
    SqlitePoolOptions::new()
        .max_connections(config.max_connections.clamp(2, 8))
        .acquire_timeout(Duration::from_secs(config.timeout_secs.max(1)))
        .connect_with(options)
        .await
}

fn mysql_ssl_mode(mode: DatabaseSslMode) -> MySqlSslMode {
    match mode {
        DatabaseSslMode::Disable => MySqlSslMode::Disabled,
        DatabaseSslMode::Prefer => MySqlSslMode::Preferred,
        DatabaseSslMode::Require => MySqlSslMode::Required,
        DatabaseSslMode::VerifyCa => MySqlSslMode::VerifyCa,
        DatabaseSslMode::VerifyFull => MySqlSslMode::VerifyIdentity,
    }
}

fn postgresql_ssl_mode(mode: DatabaseSslMode) -> PgSslMode {
    match mode {
        DatabaseSslMode::Disable => PgSslMode::Disable,
        DatabaseSslMode::Prefer => PgSslMode::Prefer,
        DatabaseSslMode::Require => PgSslMode::Require,
        DatabaseSslMode::VerifyCa => PgSslMode::VerifyCa,
        DatabaseSslMode::VerifyFull => PgSslMode::VerifyFull,
    }
}

fn validate_config(config: &DatabaseConfig) -> DatabaseResult<()> {
    if config.kind == DatabaseKind::Sqlite {
        if config.host.trim().is_empty() {
            return Err(DatabaseError::InvalidInput(
                "请选择 SQLite 数据库文件".to_owned(),
            ));
        }
        return Ok(());
    }
    if config.host.trim().is_empty() {
        return Err(DatabaseError::InvalidInput("主机不能为空".to_owned()));
    }
    if config.username.trim().is_empty() {
        return Err(DatabaseError::InvalidInput("用户名不能为空".to_owned()));
    }
    if config.port == 0 {
        return Err(DatabaseError::InvalidInput(
            "端口必须在 1 到 65535 之间".to_owned(),
        ));
    }

    Ok(())
}

/// 读取服务端版本号。失败不致命，返回空串即可。
async fn read_server_version(pool: &DatabasePool) -> String {
    let query = match pool {
        DatabasePool::Mysql(_) => "SELECT VERSION()",
        DatabasePool::Postgresql(_) => "SHOW server_version",
        DatabasePool::Sqlite(_) => "SELECT sqlite_version()",
    };

    let value: Result<String, sqlx::Error> = match pool {
        DatabasePool::Mysql(pool) => sqlx::query_scalar(query).fetch_one(pool).await,
        DatabasePool::Postgresql(pool) => sqlx::query_scalar(query).fetch_one(pool).await,
        DatabasePool::Sqlite(pool) => sqlx::query_scalar(query).fetch_one(pool).await,
    };

    value.unwrap_or_default()
}

/// 会话默认库。PostgreSQL 必须连到某个库，配置为空时读回服务端选定的那个。
async fn read_current_database(pool: &DatabasePool, configured: &str) -> String {
    if matches!(pool, DatabasePool::Sqlite(_)) {
        return "main".to_owned();
    }
    if !configured.trim().is_empty() {
        return configured.trim().to_owned();
    }

    let value: Result<Option<String>, sqlx::Error> = match pool {
        DatabasePool::Mysql(pool) => {
            sqlx::query_scalar("SELECT DATABASE()")
                .fetch_one(pool)
                .await
        }
        DatabasePool::Postgresql(pool) => sqlx::query_scalar("SELECT current_database()")
            .fetch_one(pool)
            .await
            .map(Some),
        DatabasePool::Sqlite(_) => Ok(Some("main".to_owned())),
    };

    value.ok().flatten().unwrap_or_default()
}

#[derive(Default)]
pub struct DatabaseManager {
    sessions: RwLock<HashMap<String, SessionEntry>>,
    running: RwLock<HashMap<String, RunningQuery>>,
}

impl DatabaseManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn test(&self, mut config: DatabaseConfig) -> DatabaseResult<()> {
        attach_tunnel(&mut config).await?;
        let pool = DatabasePool::connect(&config).await?;
        pool.close().await;
        Ok(())
    }

    pub async fn connect(&self, mut config: DatabaseConfig) -> DatabaseResult<DatabaseSession> {
        attach_tunnel(&mut config).await?;
        let pool = DatabasePool::connect(&config).await?;
        let server_version = read_server_version(&pool).await;
        let database = read_current_database(&pool, &config.database).await;
        let id = new_session_id();

        let session = DatabaseSession {
            session_id: id.clone(),
            kind: config.kind,
            endpoint: config.endpoint(),
            database: database.clone(),
            server_version: server_version.clone(),
            environment: config.environment,
            read_only: config.read_only,
        };

        self.sessions.write().await.insert(
            id,
            SessionEntry {
                revision: 0,
                pool,
                meta: None,
                config,
                database,
                server_version,
            },
        );

        Ok(session)
    }

    /// 后台导出独占连接池，工作区切库或关闭标签不改变任务的目标库。
    pub async fn fork_session(&self, id: &str, database: &str) -> DatabaseResult<DatabaseSession> {
        let mut config = {
            let sessions = self.sessions.read().await;
            let entry = sessions
                .get(id)
                .ok_or_else(|| DatabaseError::SessionNotFound(id.into()))?;
            let mut config = entry.config.clone();
            config.database = if database.is_empty() {
                entry.database.clone()
            } else {
                database.to_owned()
            };
            config
        };
        config.max_connections = 2;
        self.connect(config).await
    }

    pub(crate) async fn pool(&self, id: &str) -> DatabaseResult<DatabasePool> {
        self.sessions
            .read()
            .await
            .get(id)
            .map(|entry| entry.pool.clone())
            .ok_or_else(|| DatabaseError::SessionNotFound(id.to_owned()))
    }

    /// 对象树、补全等元数据读取使用独立小池，建池失败时退回主池。
    /// MySQL 通过完整库名读取元数据，使用不绑定活动库的小池，便于切库时继续读取其他库。
    pub(crate) async fn meta_pool(&self, id: &str) -> DatabaseResult<DatabasePool> {
        let (config, revision) = {
            let sessions = self.sessions.read().await;
            let entry = sessions
                .get(id)
                .ok_or_else(|| DatabaseError::SessionNotFound(id.to_owned()))?;
            if let Some(meta) = &entry.meta {
                return Ok(meta.clone());
            }
            if entry.config.kind == DatabaseKind::Sqlite {
                return Ok(entry.pool.clone());
            }
            let mut config = entry.config.clone();
            config.database = if config.kind == DatabaseKind::Mysql {
                String::new()
            } else {
                entry.database.clone()
            };
            config.max_connections = META_POOL_CONNECTIONS;
            (config, entry.revision)
        };

        let pool = match DatabasePool::connect(&config).await {
            Ok(pool) => pool,
            Err(error) => {
                log::debug!("元数据连接池创建失败，改用主连接池：{error}");
                return self.pool(id).await;
            }
        };

        let mut sessions = self.sessions.write().await;
        let entry = sessions
            .get_mut(id)
            .ok_or_else(|| DatabaseError::SessionNotFound(id.to_owned()))?;
        // MySQL 元数据池不随活动库变化；PostgreSQL 切库后才需要放弃旧库的池。
        if entry.meta.is_some()
            || (config.kind != DatabaseKind::Mysql && entry.revision != revision)
        {
            let current = entry.meta.clone().unwrap_or_else(|| entry.pool.clone());
            drop(sessions);
            pool.close().await;
            return Ok(current);
        }
        entry.meta = Some(pool.clone());
        Ok(pool)
    }

    /// 执行入口的安全检查：只读拒绝写入，生产环境危险语句需要 `confirm` 等于库名。
    pub(crate) async fn guard_sql(
        &self,
        id: &str,
        sql_text: &str,
        confirm: Option<&str>,
    ) -> DatabaseResult<()> {
        let (policy, kind, database) = self.policy(id).await?;
        guard::check(
            policy,
            guard::classify_script(sql_text, kind),
            &database,
            confirm,
        )
    }

    /// 非 SQL 文本的操作（删表、清空表、改表选项等）。`dangerous` 为 None 表示普通写入。
    pub(crate) async fn guard_action(
        &self,
        id: &str,
        dangerous: Option<String>,
        confirm: Option<&str>,
    ) -> DatabaseResult<()> {
        let (policy, _, database) = self.policy(id).await?;
        let risk = dangerous.map_or(Risk::Write, Risk::Dangerous);
        guard::check(policy, risk, &database, confirm)
    }

    async fn policy(&self, id: &str) -> DatabaseResult<(GuardPolicy, DatabaseKind, String)> {
        let sessions = self.sessions.read().await;
        let entry = sessions
            .get(id)
            .ok_or_else(|| DatabaseError::SessionNotFound(id.to_owned()))?;
        Ok((
            GuardPolicy {
                environment: entry.config.environment,
                read_only: entry.config.read_only,
            },
            entry.config.kind,
            entry.database.clone(),
        ))
    }

    /// Capture AI targets atomically; manual USE/SET cannot alter the isolated AI pool.
    pub(crate) async fn agent_config(
        &self,
        id: &str,
        database: &str,
    ) -> DatabaseResult<(DatabaseConfig, u64)> {
        let sessions = self.sessions.read().await;
        let entry = sessions
            .get(id)
            .ok_or_else(|| DatabaseError::SessionNotFound(id.into()))?;
        if entry.database != database {
            return Err(DatabaseError::InvalidInput(
                "活动数据库已改变，请重新发起 AI 请求".into(),
            ));
        }
        let mut config = entry.config.clone();
        config.database = entry.database.clone();
        config.max_connections = 2;
        config.timeout_secs = 10;
        Ok((config, entry.revision))
    }

    /// 切库会递增版本，即使切回同名库也不能沿用原有 MCP 授权。
    pub(crate) async fn codex_revision(&self, id: &str, database: &str) -> Option<u64> {
        self.sessions
            .read()
            .await
            .get(id)
            .filter(|entry| !database.is_empty() && entry.database == database)
            .map(|entry| entry.revision)
    }

    /// 设置窗口只可选择当前已有活动库的会话。
    pub(crate) async fn codex_sessions(&self) -> Vec<DatabaseSession> {
        let sessions = self.sessions.read().await;
        let mut choices: Vec<_> = sessions
            .iter()
            .filter(|(_, entry)| !entry.database.is_empty())
            .map(|(id, entry)| entry.summary(id))
            .collect();
        choices.sort_by(|a, b| a.session_id.cmp(&b.session_id));
        choices
    }

    /// 查询指定连接的当前状态，供工作区和授权界面使用。
    pub async fn describe_session(&self, id: &str) -> DatabaseResult<DatabaseSession> {
        let sessions = self.sessions.read().await;
        let entry = sessions
            .get(id)
            .ok_or_else(|| DatabaseError::SessionNotFound(id.to_owned()))?;

        Ok(entry.summary(id))
    }

    /// 用目标库重建活动连接池，避免 `USE` 只影响池内的一条连接。
    /// MySQL 保留独立的元数据池，让已经开始的库结构读取继续进行。
    pub async fn use_database(&self, id: &str, database: &str) -> DatabaseResult<DatabaseSession> {
        let mut config = {
            let sessions = self.sessions.read().await;
            sessions
                .get(id)
                .map(|entry| entry.config.clone())
                .ok_or_else(|| DatabaseError::SessionNotFound(id.to_owned()))?
        };

        if database.trim().is_empty() {
            return Err(DatabaseError::InvalidInput("库名不能为空".to_owned()));
        }

        config.database = database.trim().to_owned();
        let pool = DatabasePool::connect(&config).await?;
        let server_version = read_server_version(&pool).await;

        let (previous, previous_meta) = {
            let mut sessions = self.sessions.write().await;
            let entry = sessions
                .get_mut(id)
                .ok_or_else(|| DatabaseError::SessionNotFound(id.to_owned()))?;
            let previous = std::mem::replace(&mut entry.pool, pool);
            entry.revision += 1;
            entry.config = config.clone();
            entry.database = config.database.clone();
            entry.server_version = server_version.clone();
            let previous_meta = if config.kind == DatabaseKind::Mysql {
                None
            } else {
                entry.meta.take()
            };
            (previous, previous_meta)
        };

        previous.close().await;
        if let Some(meta) = previous_meta {
            meta.close().await;
        }

        Ok(DatabaseSession {
            session_id: id.to_owned(),
            kind: config.kind,
            endpoint: config.endpoint(),
            database: config.database,
            server_version,
            environment: config.environment,
            read_only: config.read_only,
        })
    }

    /// 登记一条正在执行的查询。同一会话同时只允许一条，重复调用会顶掉旧记录。
    pub(crate) async fn begin_query(&self, id: &str, backend_id: i64) -> RunningQuery {
        let running = RunningQuery::new(backend_id);
        self.running
            .write()
            .await
            .insert(id.to_owned(), running.clone());
        running
    }

    pub(crate) async fn end_query(&self, id: &str) {
        self.running.write().await.remove(id);
    }

    /// 取消会话上正在跑的查询。没有正在执行的语句时是空操作。
    pub async fn cancel(&self, id: &str) -> DatabaseResult<bool> {
        let Some(running) = self.running.read().await.get(id).cloned() else {
            return Ok(false);
        };

        running.cancelled.store(true, Ordering::Relaxed);
        // notify_one 会在等待 future 尚未完成注册时保留一个 permit，避免取消信号丢失。
        running.notify.notify_one();

        let pool = self.pool(id).await?;
        // 服务端取消失败不算错误：语句可能刚好自己结束了。
        if let Err(error) = pool.cancel_backend(running.backend_id).await {
            log::debug!("请求服务端取消查询失败：{error}");
        }

        Ok(true)
    }

    pub async fn disconnect(&self, id: &str) -> DatabaseResult<()> {
        self.running.write().await.remove(id);
        let entry = self.sessions.write().await.remove(id);
        match entry {
            Some(entry) => {
                entry.pool.close().await;
                if let Some(meta) = entry.meta {
                    meta.close().await;
                }
                // 配置里的隧道随 entry 释放；派生会话仍持有时继续保留。
                Ok(())
            }
            None => Err(DatabaseError::SessionNotFound(id.to_owned())),
        }
    }

    pub async fn shutdown(&self) {
        self.running.write().await.clear();
        let pools: Vec<_> = self
            .sessions
            .write()
            .await
            .drain()
            .flat_map(|(_, entry)| std::iter::once(entry.pool).chain(entry.meta))
            .collect();
        // 各连接池互不依赖，并行关闭，一个慢连接不拖住其余的。
        futures_util::future::join_all(pools.iter().map(|pool| pool.close())).await;
    }
}

/// 配置要求走 SSH 时先建隧道，再把 host/port 改写成本机转发端口。
/// 已带隧道的配置（派生会话）直接复用，不重复建立。
async fn attach_tunnel(config: &mut DatabaseConfig) -> DatabaseResult<()> {
    if config.tunnel.is_some() {
        return Ok(());
    }
    let Some(ssh) = config.ssh_tunnel.take() else {
        return Ok(());
    };
    if config.kind == DatabaseKind::Sqlite {
        return Err(DatabaseError::InvalidInput(
            "SQLite 是本地文件，不支持 SSH 隧道".to_owned(),
        ));
    }
    let tunnel = DatabaseTunnel::start(ssh, &config.host, config.port).await?;
    config.host = "127.0.0.1".to_owned();
    config.port = tunnel.local_port();
    config.tunnel = Some(tunnel);
    Ok(())
}

fn new_session_id() -> String {
    use std::sync::atomic::AtomicU64;
    static COUNTER: AtomicU64 = AtomicU64::new(1);

    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or_default();
    let sequence = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("db-{millis}-{sequence}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_config() -> DatabaseConfig {
        DatabaseConfig {
            kind: DatabaseKind::Mysql,
            host: "localhost".to_owned(),
            port: 3306,
            username: "root".to_owned(),
            password: String::new(),
            database: String::new(),
            ssl_mode: DatabaseSslMode::Disable,
            ca_certificate: String::new(),
            client_certificate: String::new(),
            client_key: String::new(),
            timeout_secs: 20,
            max_connections: 8,
            environment: Default::default(),
            read_only: false,
            ssh_tunnel: None,
            tunnel: None,
        }
    }

    #[test]
    fn session_ids_are_unique() {
        let first = new_session_id();
        let second = new_session_id();
        assert_ne!(first, second);
        assert!(first.starts_with("db-"));
    }

    #[test]
    fn rejects_empty_host() {
        let config = DatabaseConfig {
            host: String::new(),
            ..sample_config()
        };

        assert!(matches!(
            validate_config(&config),
            Err(DatabaseError::InvalidInput(_))
        ));
    }

    #[test]
    fn accepts_valid_config() {
        assert!(validate_config(&sample_config()).is_ok());
    }

    #[tokio::test]
    async fn cancelling_idle_session_is_a_no_op() {
        let manager = DatabaseManager::new();
        assert!(!manager.cancel("db-missing").await.unwrap());
    }

    #[tokio::test]
    async fn running_query_reports_cancellation() {
        let manager = DatabaseManager::new();
        let running = manager.begin_query("db-1", 42).await;
        assert!(!running.is_cancelled());

        running.cancelled.store(true, Ordering::Relaxed);
        assert!(running.is_cancelled());
        // 已经取消时不应再阻塞在通知上。
        running.wait_cancelled().await;

        manager.end_query("db-1").await;
    }
}

//! 对外 MCP 只接受授权表上的结构化参数。会话和表由桌面授权确定，不从工具参数解析。
use super::{
    browse,
    manager::DatabasePool,
    metadata,
    models::{CellValue, DatabaseColumn, DatabaseKind, RowMutation},
    mutation, query, sql, DatabaseManager,
};
use crate::error::{AppError, AppResult};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::Row;

const INACTIVE: &str = "数据库会话已关闭或已切换数据库";
const INVALID_TABLE: &str = "请选择当前数据库中的普通表";
const INVALID_ARGS: &str = "数据库操作参数无效";
const INVALID_KEY: &str = "必须提供完整且非空的主键";
const FAILED: &str = "数据库操作失败，请检查连接和表权限";
const PAGE_BYTES: usize = 256 * 1024;
const TOO_LARGE: &str = "结果过大，请减少读取行数或缩小筛选范围";

/// 按实际 JSON 转义后的字节数计量，不为检查大小再分配一份结果。
#[derive(Default)]
struct PageSize(usize);

impl std::io::Write for PageSize {
    /// 计入每个 JSON 片段，超出页预算时立即中止序列化。
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 += bytes.len();
        if self.0 > PAGE_BYTES {
            return Err(std::io::Error::other(TOO_LARGE));
        }
        Ok(bytes.len())
    }

    /// 计数器没有待写缓存。
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl PageSize {
    /// 支持逐行累计以及包含表头、主键和分页标志的最终结果复核。
    fn check(&mut self, item: &impl Serialize) -> AppResult<()> {
        serde_json::to_writer(self, item).map_err(|_| AppError::invalid_input(TOO_LARGE))
    }
}

#[derive(Serialize)]
pub(crate) struct Table {
    pub schema: String,
    pub name: String,
}

type Fields = Map<String, Value>;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    DbRead {
        #[serde(default)]
        filter: Fields,
        #[serde(default = "default_limit")]
        limit: u32,
        #[serde(default)]
        offset: u64,
    },
    DbCreate {
        values: Fields,
    },
    DbUpdate {
        key: Fields,
        values: Fields,
    },
    DbDelete {
        key: Fields,
    },
}

/// 未指定分页大小时只读前二十行。
fn default_limit() -> u32 {
    20
}

/// 隐去驱动错误中的 SQL、真实路径、连接信息和行内容。
fn failed<T>(_: T) -> AppError {
    AppError::invalid_input(FAILED)
}

struct Session<'a> {
    manager: &'a DatabaseManager,
    id: &'a str,
    database: &'a str,
    revision: u64,
    pool: DatabasePool,
}

impl<'a> Session<'a> {
    /// 使用当前会话的不可变配置独立建池，不借用工作区事务、临时表或用户修改过的连接状态。
    async fn open(
        manager: &'a DatabaseManager,
        id: &'a str,
        database: &'a str,
        write: bool,
    ) -> AppResult<Self> {
        let (mut config, revision) = manager
            .agent_config(id, database)
            .await
            .map_err(|_| AppError::invalid_input(INACTIVE))?;
        if database.is_empty() || database.trim() != database {
            return Err(AppError::invalid_input(INACTIVE));
        }
        if write {
            manager
                .guard_action(id, None, None)
                .await
                .map_err(|_| AppError::invalid_input("数据库连接为只读，无法授权写入"))?;
        } else {
            config.read_only = true;
        }
        let pool = if config.kind == DatabaseKind::Sqlite {
            // 原文件丢失时不可创建新库，且只能读写主文件。
            if database != "main" {
                return Err(AppError::invalid_input(INACTIVE));
            }
            let options = SqliteConnectOptions::new()
                .filename(config.host.trim())
                .read_only(config.read_only)
                .row_buffer_size(1)
                .foreign_keys(true);
            DatabasePool::Sqlite(
                SqlitePoolOptions::new()
                    .max_connections(1)
                    .connect_with(options)
                    .await
                    .map_err(failed)?,
            )
        } else {
            DatabasePool::connect(&config).await.map_err(failed)?
        };
        Ok(Self {
            manager,
            id,
            database,
            revision,
            pool,
        })
    }

    /// 元数据查询、读页及提交前都要核对原会话，不能因切库而重新定位同名表。
    async fn check(&self) -> AppResult<()> {
        if self.manager.codex_revision(self.id, self.database).await != Some(self.revision) {
            return Err(AppError::invalid_input(INACTIVE));
        }
        Ok(())
    }

    /// 仅列出本库的普通表，排除视图、外部表、系统对象、虚拟表及可能读取未授权子表的继承父表。
    async fn tables(&self) -> AppResult<Vec<Table>> {
        let rows: Vec<(String, String)> = match &self.pool {
            DatabasePool::Mysql(pool) => sqlx::query_as(
                "SELECT CAST(TABLE_SCHEMA AS CHAR CHARACTER SET utf8mb4), CAST(TABLE_NAME AS CHAR CHARACTER SET utf8mb4)
                 FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE()
                 AND TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys')
                 AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME")
                .fetch_all(pool).await,
            DatabasePool::Postgresql(pool) => sqlx::query_as(
                "SELECT n.nspname::text, c.relname::text FROM pg_catalog.pg_class c
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                 WHERE c.relkind = 'r' AND n.nspname <> 'information_schema'
                 AND n.nspname !~ '^pg_' AND current_database()::text = $1
                 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits WHERE inhparent = c.oid)
                 ORDER BY n.nspname, c.relname")
                .bind(self.database).fetch_all(pool).await,
            DatabasePool::Sqlite(pool) => sqlx::query_as(
                "SELECT schema, name FROM pragma_table_list WHERE schema = 'main'
                 AND type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
                .fetch_all(pool).await,
        }.map_err(failed)?;
        self.check().await?;
        Ok(rows
            .into_iter()
            .filter(|(schema, name)| {
                (self.pool.kind() == DatabaseKind::Postgresql || schema == self.database)
                    && valid_name(schema)
                    && valid_name(name)
            })
            .map(|(schema, name)| Table { schema, name })
            .collect())
    }

    /// 授权和调用时都从数据库重查对象与主键，避免表被替换或主键变化后沿用旧条件。
    async fn columns(
        &self,
        schema: &str,
        table: &str,
        write: bool,
        needs_key: bool,
    ) -> AppResult<Vec<DatabaseColumn>> {
        if !self
            .tables()
            .await?
            .iter()
            .any(|item| item.schema == schema && item.name == table)
        {
            return Err(AppError::invalid_input(INVALID_TABLE));
        }
        // MySQL 的普通表不一定支持事务，只有引擎明确支持回滚时才能授权或执行写入。
        if let (true, DatabasePool::Mysql(pool)) = (write, &self.pool) {
            let transactional: i64 = sqlx::query_scalar(
                "SELECT CAST(COUNT(*) AS SIGNED)
                 FROM information_schema.tables t
                 JOIN information_schema.engines e ON e.engine = t.engine
                 WHERE CAST(t.table_schema AS BINARY) = CAST(? AS BINARY)
                 AND CAST(t.table_name AS BINARY) = CAST(? AS BINARY)
                 AND t.table_type = 'BASE TABLE' AND e.transactions = 'YES'",
            )
            .bind(schema)
            .bind(table)
            .fetch_one(pool)
            .await
            .map_err(failed)?;
            if transactional != 1 {
                return Err(AppError::invalid_input(
                    "仅支持可回滚事务的 MySQL 数据表写入",
                ));
            }
        }
        let columns = metadata::describe_object(&self.pool, schema, table)
            .await
            .map_err(failed)?;
        if columns.is_empty() {
            return Err(AppError::invalid_input(INVALID_TABLE));
        }
        if needs_key && !columns.iter().any(|column| column.primary_key) {
            return Err(AppError::invalid_input("更新或删除需要表具有主键"));
        }
        self.check().await?;
        Ok(columns)
    }

    /// 使用固定等值条件和完整主键排序，逐行限制响应大小，不向客户端返回 SQL 或执行细节。
    async fn read(
        &self,
        target: (&str, &str),
        columns: &[DatabaseColumn],
        filter: Vec<CellValue>,
        limit: u32,
        offset: u64,
    ) -> AppResult<Value> {
        if !(1..=100).contains(&limit) || offset > i64::MAX as u64 {
            return Err(AppError::invalid_input(INVALID_ARGS));
        }
        let kind = self.pool.kind();
        let names: Vec<_> = columns.iter().map(|c| c.name.as_str()).collect();
        let primary: Vec<_> = columns
            .iter()
            .filter(|c| c.primary_key)
            .map(|c| c.name.as_str())
            .collect();
        let quote = |names: &[&str]| {
            names
                .iter()
                .map(|name| sql::quote_identifier(name, kind))
                .collect::<Vec<_>>()
                .join(", ")
        };
        let mut statement = format!(
            "SELECT {} FROM {}",
            quote(&names),
            sql::qualified_name(target.0, target.1, kind)
        );
        let mut values = Vec::new();
        let casts = columns
            .iter()
            .map(|c| (c.name.clone(), c.data_type.clone()))
            .collect();
        for (i, cell) in filter.into_iter().enumerate() {
            statement.push_str(if i == 0 { " WHERE " } else { " AND " });
            statement.push_str(&sql::quote_identifier(&cell.column, kind));
            if let Some(value) = cell.value {
                values.push(value);
                statement.push_str(" = ");
                if kind == DatabaseKind::Postgresql {
                    statement.push_str(&browse::cast_placeholder(
                        &format!("${}", values.len()),
                        &cell.column,
                        kind,
                        &casts,
                    ));
                } else {
                    statement.push('?');
                }
            } else {
                statement.push_str(" IS NULL");
            }
        }
        if !primary.is_empty() {
            statement.push_str(" ORDER BY ");
            statement.push_str(&quote(&primary));
        }
        statement.push_str(&format!(" LIMIT {} OFFSET {offset}", limit + 1));
        let mut rows = Vec::new();
        let mut has_more = false;
        let mut size = PageSize::default();
        macro_rules! fetch {
            ($pool:expr, $decode:path) => {{
                let mut query = sqlx::query(&statement);
                for value in &values {
                    query = query.bind(value.as_str());
                }
                let mut stream = query.fetch($pool);
                while let Some(row) = stream.try_next().await.map_err(failed)? {
                    if rows.len() == limit as usize {
                        has_more = true;
                        break;
                    }
                    // 直接借用驱动中的字节，不先复制超大文本、解析 JSON 或展开 Base64。
                    let mut raw_bytes = 0;
                    for index in 0..row.len() {
                        if let Some(bytes) = row
                            .try_get_unchecked::<Option<&[u8]>, _>(index)
                            .map_err(failed)?
                        {
                            raw_bytes += bytes.len();
                            if raw_bytes > PAGE_BYTES {
                                return Err(AppError::invalid_input(TOO_LARGE));
                            }
                        }
                    }
                    let cells = $decode(&row);
                    size.check(&cells)?;
                    rows.push(cells);
                }
            }};
        }
        match &self.pool {
            DatabasePool::Mysql(pool) => fetch!(pool, query::decode_mysql_row),
            DatabasePool::Postgresql(pool) => fetch!(pool, query::decode_postgresql_row),
            DatabasePool::Sqlite(pool) => fetch!(pool, query::decode_sqlite_row),
        }
        self.check().await?;
        let page = json!({"columns":names, "primaryKey":primary, "rows":rows, "hasMore":has_more});
        PageSize::default().check(&page)?;
        Ok(page)
    }

    /// 只执行参数化的单行改动。多行命中、会话断开或版本变化时不提交。
    async fn write(&self, schema: &str, table: &str, edit: RowMutation) -> AppResult<Value> {
        let casts = metadata::column_cast_types(&self.pool, schema, table)
            .await
            .map_err(failed)?;
        let mut prepared =
            mutation::prepare(schema, table, &edit, self.pool.kind(), &casts).map_err(failed)?;
        // 覆盖 SQLite 表级 ON CONFLICT REPLACE，避免仅授权新增时隐式删除已有记录。
        if self.pool.kind() == DatabaseKind::Sqlite && !matches!(edit, RowMutation::Delete { .. }) {
            prepared.statement = prepared.statement.replacen(' ', " OR ABORT ", 1);
        }
        self.check().await?;
        macro_rules! execute {
            ($pool:expr) => {{
                let mut tx = $pool.begin().await.map_err(failed)?;
                let mut query = sqlx::query(&prepared.statement);
                for value in &prepared.values {
                    query = query.bind(value.as_deref());
                }
                let affected = query.execute(&mut *tx).await.map_err(failed)?.rows_affected();
                if affected > 1 {
                    return Err(AppError::invalid_input(INVALID_KEY));
                }
                self.check().await?;
                tx.commit().await.map_err(failed)?;
                Ok(json!({ "affectedRows": affected }))
            }};
        }
        match &self.pool {
            DatabasePool::Mysql(pool) => execute!(pool),
            DatabasePool::Postgresql(pool) => execute!(pool),
            DatabasePool::Sqlite(pool) => execute!(pool),
        }
    }
}

/// 不接受会被现有查询层裁剪或规范化为另一对象的标识符。
fn valid_name(name: &str) -> bool {
    name.trim() == name && browse::ensure_identifier(name).is_ok()
}

/// 只允许表中真实存在的列及标量参数，所有值随后通过驱动绑定。
fn cells(
    fields: Fields,
    columns: &[DatabaseColumn],
    kind: DatabaseKind,
) -> AppResult<Vec<CellValue>> {
    fields
        .into_iter()
        .map(|(column, cell)| {
            if !valid_name(&column) || !columns.iter().any(|item| item.name == column) {
                return Err(AppError::invalid_input(INVALID_ARGS));
            }
            let value = match cell {
                Value::Null => None,
                Value::String(text) => Some(text),
                Value::Number(n) => Some(n.to_string()),
                Value::Bool(b) if kind == DatabaseKind::Postgresql => Some(b.to_string()),
                Value::Bool(b) => Some(u8::from(b).to_string()),
                _ => return Err(AppError::invalid_input(INVALID_ARGS)),
            };
            Ok(CellValue { column, value })
        })
        .collect()
}

/// 设置窗口按已选会话加载允许勾选的表，结果不含数据或建表语句。
pub(crate) async fn tables(
    manager: &DatabaseManager,
    session_id: &str,
    database: &str,
) -> AppResult<Vec<Table>> {
    Session::open(manager, session_id, database, false)
        .await?
        .tables()
        .await
}

/// 保存授权前检查目标、写保护与更新、删除所需的主键。
pub(crate) async fn validate(
    manager: &DatabaseManager,
    session_id: &str,
    database: &str,
    schema: &str,
    table: &str,
    write: bool,
    needs_key: bool,
) -> AppResult<()> {
    let session = Session::open(manager, session_id, database, write).await?;
    session.columns(schema, table, write, needs_key).await?;
    Ok(())
}

/// 上层已按工具名核对授权。本层逐项校验该工具允许的参数，禁止更换目标及传入 SQL。
pub(crate) async fn call(
    manager: &DatabaseManager,
    (session_id, expected_revision): (&str, u64),
    database: &str,
    schema: &str,
    table: &str,
    tool: &str,
    args: Value,
) -> AppResult<Value> {
    let invalid = || AppError::invalid_input(INVALID_ARGS);
    if !args.is_object() {
        return Err(invalid());
    }
    let request: Request = serde_json::from_value(json!({(tool):args})).map_err(|_| invalid())?;
    let write = !matches!(request, Request::DbRead { .. });
    let needs_key = matches!(request, Request::DbDelete { .. } | Request::DbUpdate { .. });
    let session = Session::open(manager, session_id, database, write).await?;
    if session.revision != expected_revision {
        return Err(AppError::invalid_input(INACTIVE));
    }
    let kind = session.pool.kind();
    let columns = session.columns(schema, table, write, needs_key).await?;
    let primary: Vec<_> = columns
        .iter()
        .filter(|column| column.primary_key)
        .map(|column| &column.name)
        .collect();
    // UPDATE 与 DELETE 必须逐列精确匹配完整主键，不接受空值、额外列或部分联合主键。
    let keys = |key: Fields| {
        if primary.is_empty()
            || key.len() != primary.len()
            || primary
                .iter()
                .any(|name| key.get(*name).is_none_or(Value::is_null))
        {
            return Err(AppError::invalid_input(INVALID_KEY));
        }
        cells(key, &columns, kind)
    };
    let values = |fields: Fields| {
        if fields.is_empty() {
            return Err(invalid());
        }
        cells(fields, &columns, kind)
    };
    let edit = match request {
        Request::DbCreate { values: fields } => RowMutation::Insert {
            values: values(fields)?,
        },
        Request::DbUpdate {
            key,
            values: fields,
        } => RowMutation::Update {
            keys: keys(key)?,
            changes: values(fields)?,
        },
        Request::DbDelete { key } => RowMutation::Delete { keys: keys(key)? },
        Request::DbRead {
            filter,
            limit,
            offset,
        } => {
            let filter = cells(filter, &columns, kind)?;
            return session
                .read((schema, table), &columns, filter, limit, offset)
                .await;
        }
    };
    session.write(schema, table, edit).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::models::DatabaseConfig;

    /// 只用新建的本地临时文件模拟工作区，测试不接触用户数据库。
    async fn fixture() -> (tempfile::TempDir, DatabaseManager, DatabaseConfig, String) {
        let dir = tempfile::tempdir().unwrap();
        let config: DatabaseConfig = serde_json::from_value(json!({
            "kind": "sqlite", "host": dir.path().join("test.sqlite"), "port": 0, "username": ""
        }))
        .unwrap();
        let manager = DatabaseManager::new();
        let id = manager.connect(config.clone()).await.unwrap().session_id;
        let DatabasePool::Sqlite(pool) = manager.pool(&id).await.unwrap() else {
            unreachable!()
        };
        sqlx::raw_sql(
            "CREATE TABLE items (a INTEGER, b TEXT, note TEXT UNIQUE ON CONFLICT REPLACE, PRIMARY KEY(a,b));
             CREATE TABLE no_key (value TEXT);
             CREATE VIEW hidden AS SELECT * FROM items;
             INSERT INTO items VALUES (1,'x','keep'), (1,'y',NULL);"
        ).execute(&pool).await.unwrap();
        (dir, manager, config, id)
    }

    /// 读写只返回表格数据或行数，验证参数内容不被当作 SQL，且不会泄露驱动错误。
    #[tokio::test]
    async fn scoped_crud_uses_bound_values_and_isolated_sessions() {
        let (_dir, manager, _, id) = fixture().await;
        let names = tables(&manager, &id, "main").await.unwrap();
        assert_eq!(
            names.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
            ["items", "no_key"]
        );
        let run =
            async |tool, args| call(&manager, (&id, 0), "main", "main", "items", tool, args).await;
        let text = "'; DELETE FROM items; --";
        let changed = json!({"affectedRows":1});
        assert_eq!(
            run("db_create", json!({"values":{"a":2,"b":"z","note":text}}))
                .await
                .unwrap(),
            changed
        );
        let result = run("db_read", json!({"filter":{"note":text}}))
            .await
            .unwrap();
        assert_eq!(result["columns"], json!(["a", "b", "note"]));
        assert_eq!(result["primaryKey"], json!(["a", "b"]));
        assert_eq!(result["rows"], json!([["2", "z", text]]));
        let page = run("db_read", json!({"filter":{"a":1}, "limit":1}))
            .await
            .unwrap();
        assert_eq!(page["hasMore"], true);
        assert_eq!(page["rows"], json!([["1", "x", "keep"]]));
        assert_eq!(
            run(
                "db_update",
                json!({"key":{"a":2,"b":"z"},"values":{"note":null}})
            )
            .await
            .unwrap(),
            changed
        );
        let page = run(
            "db_read",
            json!({"filter":{"note":null},"limit":1,"offset":1}),
        )
        .await
        .unwrap();
        assert_eq!(page["rows"], json!([["2", "z", null]]));
        assert_eq!(
            run("db_delete", json!({"key":{"a":2,"b":"z"}}))
                .await
                .unwrap(),
            changed
        );
        let error = run("db_create", json!({"values":{"a":2,"b":"z","note":"keep"}}))
            .await
            .unwrap_err();
        assert_eq!(error.message, FAILED);
        assert_eq!(
            run("db_read", json!({"filter":{"note":"keep"}}))
                .await
                .unwrap()["rows"],
            json!([["1", "x", "keep"]])
        );
        let DatabasePool::Sqlite(pool) = manager.pool(&id).await.unwrap() else {
            unreachable!()
        };
        let mut pending = pool.begin().await.unwrap();
        sqlx::query("DELETE FROM items")
            .execute(&mut *pending)
            .await
            .unwrap();
        assert_eq!(
            run("db_read", json!({})).await.unwrap()["rows"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        pending.rollback().await.unwrap();
        manager.shutdown().await;
    }

    /// 大字段须在解码前拦截，JSON 转义和表头造成的超限也不能提交给客户端。
    #[tokio::test]
    async fn bounds_binary_rows_escaped_values_and_complete_page() {
        let (_dir, manager, _, id) = fixture().await;
        let DatabasePool::Sqlite(pool) = manager.pool(&id).await.unwrap() else {
            unreachable!()
        };
        let read = async || {
            call(
                &manager,
                (&id, 0),
                "main",
                "main",
                "items",
                "db_read",
                json!({"limit":1}),
            )
            .await
        };
        sqlx::query("UPDATE items SET note=zeroblob(270000) WHERE b='x'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(read().await.unwrap_err().message, TOO_LARGE);
        for note in ["\n".repeat(PAGE_BYTES / 2), "x".repeat(PAGE_BYTES - 64)] {
            sqlx::query("UPDATE items SET note=? WHERE b='x'")
                .bind(note)
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(read().await.unwrap_err().message, TOO_LARGE);
        }
        sqlx::query("UPDATE items SET note=zeroblob(3) WHERE b='x'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            read().await.unwrap()["rows"],
            json!([["1", "x", "base64:AAAA"]])
        );
        manager.shutdown().await;
    }

    /// 校验目标、只读保护、切库版本、完整主键以及未知参数均不能绕过。
    #[tokio::test]
    async fn rejects_invalid_scope_keys_and_unstructured_inputs() {
        let (_dir, manager, mut config, id) = fixture().await;
        for (tool, args) in [
            ("db_read", json!({"whereSql":"1=1"})),
            ("db_read", json!({"table":"hidden"})),
            ("db_read", json!({"filter":{"not_a_column":1}})),
            ("db_read", json!({"filter":{"a":{"$ne":1}}})),
            ("db_read", json!({"limit":0})),
            ("db_read", json!({"limit":101})),
            ("db_read", json!({"offset":-1})),
            ("db_create", json!({"values":{}})),
            ("db_update", json!({"key":{"a":1},"values":{"note":"x"}})),
            ("db_delete", json!({"key":{"a":1,"b":null}})),
            ("db_delete", json!({"key":{"a":1,"b":"x","note":"keep"}})),
            ("db_delete", json!({"key":{"a":1,"note":"keep"}})),
            ("db_sql", json!({"sql":"DELETE FROM items"})),
        ] {
            assert!(
                call(&manager, (&id, 0), "main", "main", "items", tool, args)
                    .await
                    .is_err()
            );
        }
        for (database, schema, table) in [
            ("other", "main", "items"),
            ("main", "other", "items"),
            ("main", "main", "hidden"),
            ("main", "main", "sqlite_master"),
            ("main", "main", "no_key"),
            ("main", "main", "items "),
        ] {
            assert!(validate(&manager, &id, database, schema, table, true, true)
                .await
                .is_err());
        }
        config.read_only = true;
        let read_only = manager.connect(config).await.unwrap().session_id;
        assert!(
            validate(&manager, &read_only, "main", "main", "items", false, false)
                .await
                .is_ok()
        );
        assert!(call(
            &manager,
            (&read_only, 0),
            "main",
            "main",
            "items",
            "db_delete",
            json!({"key":{"a":1,"b":"x"}})
        )
        .await
        .is_err());
        let session = Session::open(&manager, &id, "main", false).await.unwrap();
        manager.use_database(&id, "main").await.unwrap();
        assert!(session.check().await.is_err());
        // 已通过入口鉴权但尚未打开独立连接的旧请求不能沿用同名库的新版本。
        let stale = call(
            &manager,
            (&id, session.revision),
            "main",
            "main",
            "items",
            "db_delete",
            json!({"key":{"a":1,"b":"x"}}),
        )
        .await
        .unwrap_err();
        assert_eq!(stale.message, INACTIVE);
        let current = manager.codex_revision(&id, "main").await.unwrap();
        let page = call(
            &manager,
            (&id, current),
            "main",
            "main",
            "items",
            "db_read",
            json!({"filter":{"b":"x"}}),
        )
        .await
        .unwrap();
        assert_eq!(page["rows"], json!([["1", "x", "keep"]]));
        manager.shutdown().await;
        assert!(tables(&manager, &id, "main").await.is_err());
    }
}

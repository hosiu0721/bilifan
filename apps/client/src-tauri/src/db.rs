use crate::db_accounts::{db_file_path, read_active_scope};
use rusqlite::types::Value as SqlVal;
use rusqlite::{params_from_iter, Connection, TransactionBehavior};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{State, Webview};

pub(crate) struct DbInner {
    pub(crate) data_dir: PathBuf,
    pub(crate) active_uid: u64,
    pub(crate) conn: Option<Connection>,
}

pub struct DbState {
    pub(crate) inner: Mutex<DbInner>,
}

#[derive(Debug, Deserialize)]
pub struct SqlStatement {
    pub sql: String,
    #[serde(default)]
    pub params: Vec<Value>,
}

fn json_to_sql(v: &Value) -> SqlVal {
    match v {
        Value::Null => SqlVal::Null,
        Value::Bool(b) => SqlVal::Integer(if *b { 1 } else { 0 }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                SqlVal::Integer(i)
            } else if let Some(f) = n.as_f64() {
                SqlVal::Real(f)
            } else {
                SqlVal::Null
            }
        }
        Value::String(s) => SqlVal::Text(s.clone()),
        other => SqlVal::Text(other.to_string()),
    }
}

fn sql_to_json(v: rusqlite::types::ValueRef<'_>) -> Value {
    match v {
        rusqlite::types::ValueRef::Null => Value::Null,
        rusqlite::types::ValueRef::Integer(i) => Value::from(i),
        rusqlite::types::ValueRef::Real(f) => Value::from(f),
        rusqlite::types::ValueRef::Text(bytes) => {
            Value::String(String::from_utf8_lossy(bytes).into_owned())
        }
        rusqlite::types::ValueRef::Blob(b) => {
            Value::Array(b.iter().map(|x| Value::from(*x)).collect())
        }
    }
}

pub(crate) fn open_wal_connection(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建数据库目录失败: {e}"))?;
    }
    let conn = Connection::open(path).map_err(|e| format!("打开 SQLite 失败: {e}"))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;",
    )
    .map_err(|e| format!("初始化 SQLite WAL 失败: {e}"))?;
    Ok(conn)
}

impl DbState {
    pub fn open(base_db_path: &Path) -> Result<Self, String> {
        let data_dir = base_db_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        std::fs::create_dir_all(&data_dir).map_err(|e| format!("创建数据库目录失败: {e}"))?;

        let active_uid = read_active_scope(&data_dir);
        let initial_path = if active_uid > 0 {
            db_file_path(&data_dir, active_uid)
        } else {
            base_db_path.to_path_buf()
        };
        let conn = open_wal_connection(&initial_path)?;
        Ok(Self {
            inner: Mutex::new(DbInner {
                data_dir,
                active_uid,
                conn: Some(conn),
            }),
        })
    }

    pub fn select(&self, sql: &str, params: &[Value]) -> Result<Vec<Value>, String> {
        let guard = self.inner.lock().map_err(|_| "数据库锁已损坏".to_string())?;
        let conn = guard
            .conn
            .as_ref()
            .ok_or_else(|| "数据库连接未就绪".to_string())?;
        let mut stmt = conn
            .prepare(sql)
            .map_err(|e| format!("SQL 预处理失败: {e}"))?;
        // M3-4：基于 sqlite3_stmt_readonly 强校验，拦截写型 PRAGMA / INSERT RETURNING / DELETE 等一切写操作
        if !stmt.readonly() {
            return Err("sql_select 仅允许只读语句".to_string());
        }
        let col_names: Vec<String> = stmt
            .column_names()
            .iter()
            .map(|s| s.to_string())
            .collect();
        let bound: Vec<SqlVal> = params.iter().map(json_to_sql).collect();
        let mut rows = stmt
            .query(params_from_iter(bound.iter()))
            .map_err(|e| format!("SQL 查询失败: {e}"))?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().map_err(|e| format!("读取行失败: {e}"))? {
            let mut obj = Map::with_capacity(col_names.len());
            for (idx, name) in col_names.iter().enumerate() {
                let val = row
                    .get_ref(idx)
                    .map(sql_to_json)
                    .map_err(|e| format!("读取列 {name} 失败: {e}"))?;
                obj.insert(name.clone(), val);
            }
            out.push(Value::Object(obj));
        }
        Ok(out)
    }

    pub fn batch(&self, statements: &[SqlStatement]) -> Result<(), String> {
        if statements.is_empty() {
            return Ok(());
        }
        let mut guard = self.inner.lock().map_err(|_| "数据库锁已损坏".to_string())?;
        let conn = guard
            .conn
            .as_mut()
            .ok_or_else(|| "数据库连接未就绪".to_string())?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("开启 Immediate 事务失败: {e}"))?;
        for item in statements {
            let bound: Vec<SqlVal> = item.params.iter().map(json_to_sql).collect();
            tx.execute(&item.sql, params_from_iter(bound.iter()))
                .map_err(|e| format!("执行事务语句失败: {e}"))?;
        }
        tx.commit().map_err(|e| format!("提交事务失败: {e}"))?;
        Ok(())
    }

    #[allow(dead_code)]
    pub fn checkpoint(&self) {
        if let Ok(guard) = self.inner.lock() {
            if let Some(conn) = guard.conn.as_ref() {
                let _ = conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
            }
        }
    }
}

pub fn ensure_main_window(webview: &Webview) -> Result<(), String> {
    if webview.label() != "main" {
        return Err(format!("禁止非主窗口调用本地命令: {}", webview.label()));
    }
    Ok(())
}

#[tauri::command]
pub fn sql_select(
    webview: Webview,
    db: State<'_, DbState>,
    sql: String,
    params: Option<Vec<Value>>,
) -> Result<Vec<Value>, String> {
    ensure_main_window(&webview)?;
    db.select(&sql, &params.unwrap_or_default())
}

#[tauri::command]
pub fn sql_batch(
    webview: Webview,
    db: State<'_, DbState>,
    statements: Vec<SqlStatement>,
) -> Result<(), String> {
    ensure_main_window(&webview)?;
    db.batch(&statements)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn wal_mode_and_immediate_batch_rollback_on_error() {
        let dir = std::env::temp_dir().join(format!("bilifan-db-test-{}", uuid::Uuid::new_v4()));
        let db_path = dir.join("bilifan.db");
        let state = DbState::open(&db_path).expect("open db");

        let mode = state
            .select("SELECT journal_mode FROM pragma_journal_mode", &[])
            .expect("query journal_mode");
        assert_eq!(
            mode[0]["journal_mode"].as_str().unwrap_or("").to_ascii_lowercase(),
            "wal"
        );

        state
            .batch(&[SqlStatement {
                sql: "CREATE TABLE meta (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)".into(),
                params: vec![],
            }])
            .expect("create table");

        let err = state.batch(&[
            SqlStatement {
                sql: "INSERT INTO meta (key, value_json) VALUES (?, ?)".into(),
                params: vec![json!("should_rollback"), json!("1")],
            },
            SqlStatement {
                sql: "INSERT INTO missing_table_xyz (x) VALUES (1)".into(),
                params: vec![],
            },
        ]);
        assert!(err.is_err());

        let rows = state
            .select(
                "SELECT value_json FROM meta WHERE key = ?",
                &[json!("should_rollback")],
            )
            .expect("select after rollback");
        assert!(rows.is_empty(), "失败事务的第一条写入必须完整回滚");

        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reject_write_and_mutating_pragma_in_sql_select() {
        let dir = std::env::temp_dir().join(format!("bilifan-db-ro-{}", uuid::Uuid::new_v4()));
        let state = DbState::open(&dir.join("bilifan.db")).expect("open db");
        state
            .batch(&[SqlStatement {
                sql: "CREATE TABLE meta (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)".into(),
                params: vec![],
            }])
            .expect("create meta");

        assert!(state.select("DELETE FROM meta", &[]).is_err());
        assert!(state
            .select("INSERT INTO meta VALUES ('k', 'v') RETURNING key", &[])
            .is_err());
        assert!(state.select("PRAGMA user_version = 9", &[]).is_err());
        assert!(state.select("PRAGMA journal_mode = DELETE", &[]).is_err());

        let mode = state
            .select("SELECT journal_mode FROM pragma_journal_mode", &[])
            .expect("readonly pragma_journal_mode");
        assert_eq!(
            mode[0]["journal_mode"].as_str().unwrap_or("").to_ascii_lowercase(),
            "wal"
        );
        let ver = state
            .select("SELECT user_version FROM pragma_user_version", &[])
            .expect("readonly pragma_user_version");
        assert_eq!(ver[0]["user_version"].as_i64(), Some(0));

        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

use crate::db::{ensure_main_window, open_wal_connection, DbState};
use crate::db_inspect::{
    file_mtime_ms, inspect_connection, inspect_db_file, read_bundle_from_conn,
    read_bundle_from_db_file, read_categories_from_conn, read_categories_from_db_file,
    AccountRawBundleRecord, CategoryDefRecord,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::{State, Webview};

const ACTIVE_SCOPE_FILE: &str = "active_scope.json";

#[derive(Debug, Serialize, Deserialize)]
struct ActiveScopeRecord {
    uid: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAccountEntry {
    pub mid: u64,
    pub uname: String,
    pub face: String,
    pub up_count: u64,
    pub updated_at: u64,
}

pub(crate) fn db_file_path(data_dir: &Path, uid: u64) -> PathBuf {
    if uid > 0 {
        data_dir.join(format!("bilifan-{uid}.db"))
    } else {
        data_dir.join("bilifan.db")
    }
}

pub(crate) fn read_active_scope(data_dir: &Path) -> u64 {
    let path = data_dir.join(ACTIVE_SCOPE_FILE);
    let Ok(raw) = std::fs::read_to_string(path) else {
        return 0;
    };
    serde_json::from_str::<ActiveScopeRecord>(&raw)
        .map(|r| r.uid)
        .unwrap_or(0)
}

fn write_active_scope(data_dir: &Path, uid: u64) -> Result<(), String> {
    let path = data_dir.join(ACTIVE_SCOPE_FILE);
    let text = serde_json::to_string(&ActiveScopeRecord { uid })
        .map_err(|e| format!("序列化 active_scope 失败: {e}"))?;
    std::fs::write(path, text).map_err(|e| format!("写入 active_scope.json 失败: {e}"))
}

fn scan_scoped_db_uids(data_dir: &Path) -> Vec<u64> {
    let Ok(entries) = std::fs::read_dir(data_dir) else {
        return Vec::new();
    };
    let mut uids = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(s) = name.to_str() else { continue };
        if let Some(mid_str) = s.strip_prefix("bilifan-").and_then(|r| r.strip_suffix(".db")) {
            if !mid_str.is_empty() && mid_str.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(uid) = mid_str.parse::<u64>() {
                    if uid > 0 {
                        uids.push(uid);
                    }
                }
            }
        }
    }
    uids.sort_unstable();
    uids.dedup();
    uids
}

fn remove_sqlite_files(base_path: &Path) -> Result<(), String> {
    if base_path.exists() {
        std::fs::remove_file(base_path)
            .map_err(|e| format!("删除数据库文件 {} 失败: {e}", base_path.display()))?;
    }
    for suffix in ["-wal", "-shm"] {
        let sidecar = PathBuf::from(format!("{}{}", base_path.display(), suffix));
        if sidecar.exists() {
            let _ = std::fs::remove_file(sidecar);
        }
    }
    Ok(())
}

fn should_migrate_legacy_db(legacy_path: &Path, target_uid: u64, has_other_scoped_dbs: bool) -> bool {
    if !legacy_path.exists() || target_uid == 0 {
        return false;
    }
    let Ok(conn) = Connection::open(legacy_path) else {
        return false;
    };
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    let info = inspect_connection(&conn);
    drop(conn);
    match info.account_mid {
        Some(mid) => mid == target_uid,
        None => info.total_ups > 0 && !has_other_scoped_dbs,
    }
}

impl DbState {
    pub fn get_active_scope(&self) -> Result<u64, String> {
        let guard = self.inner.lock().map_err(|_| "数据库锁已损坏".to_string())?;
        Ok(guard.active_uid)
    }

    pub fn switch_scope(&self, uid: u64) -> Result<(), String> {
        let mut guard = self.inner.lock().map_err(|_| "数据库锁已损坏".to_string())?;
        if guard.active_uid == uid && guard.conn.is_some() {
            write_active_scope(&guard.data_dir, uid)?;
            return Ok(());
        }

        let prev_uid = guard.active_uid;
        if let Some(old_conn) = guard.conn.take() {
            let _ = old_conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            drop(old_conn);
        }

        let target_path = db_file_path(&guard.data_dir, uid);
        if uid > 0 && !target_path.exists() {
            let legacy_path = db_file_path(&guard.data_dir, 0);
            let existing_scoped = scan_scoped_db_uids(&guard.data_dir);
            if should_migrate_legacy_db(&legacy_path, uid, !existing_scoped.is_empty()) {
                std::fs::copy(&legacy_path, &target_path)
                    .map_err(|e| format!("迁移旧版单库至 bilifan-{uid}.db 失败: {e}"))?;
            }
        }

        match open_wal_connection(&target_path) {
            Ok(new_conn) => {
                guard.conn = Some(new_conn);
                guard.active_uid = uid;
                write_active_scope(&guard.data_dir, uid)?;
                Ok(())
            }
            Err(err) => {
                if let Ok(fallback) = open_wal_connection(&db_file_path(&guard.data_dir, prev_uid))
                {
                    guard.conn = Some(fallback);
                    guard.active_uid = prev_uid;
                }
                Err(err)
            }
        }
    }

    pub fn list_accounts(&self) -> Result<Vec<StoredAccountEntry>, String> {
        let guard = self.inner.lock().map_err(|_| "数据库锁已损坏".to_string())?;
        let mut by_mid: HashMap<u64, StoredAccountEntry> = HashMap::new();

        for uid in scan_scoped_db_uids(&guard.data_dir) {
            let path = db_file_path(&guard.data_dir, uid);
            let info_opt = if uid == guard.active_uid {
                guard.conn.as_ref().map(inspect_connection)
            } else {
                inspect_db_file(&path)
            };
            let Some(info) = info_opt else { continue };
            if info.account_mid.is_none() && info.total_ups == 0 {
                continue;
            }
            let updated_at = file_mtime_ms(&path).max(info.max_ts);
            by_mid.insert(
                uid,
                StoredAccountEntry {
                    mid: uid,
                    uname: info.uname,
                    face: info.face,
                    up_count: info.active_ups,
                    updated_at,
                },
            );
        }

        // 兼容尚未迁移的有效旧单库 bilifan.db
        let legacy_path = db_file_path(&guard.data_dir, 0);
        let legacy_info = if guard.active_uid == 0 {
            guard.conn.as_ref().map(inspect_connection)
        } else {
            inspect_db_file(&legacy_path)
        };
        if let Some(info) = legacy_info {
            if let Some(mid) = info.account_mid {
                by_mid.entry(mid).or_insert_with(|| StoredAccountEntry {
                    mid,
                    uname: info.uname,
                    face: info.face,
                    up_count: info.active_ups,
                    updated_at: file_mtime_ms(&legacy_path).max(info.max_ts),
                });
            }
        }

        let mut out: Vec<StoredAccountEntry> = by_mid.into_values().collect();
        out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.mid.cmp(&b.mid)));
        Ok(out)
    }

    pub fn get_account_categories(&self, uid: u64) -> Result<Vec<CategoryDefRecord>, String> {
        if uid == 0 {
            return Ok(Vec::new());
        }
        let guard = self.inner.lock().map_err(|_| "数据库锁已损坏".to_string())?;
        if guard.active_uid == uid {
            return Ok(guard
                .conn
                .as_ref()
                .map(read_categories_from_conn)
                .unwrap_or_default());
        }

        let scoped_path = db_file_path(&guard.data_dir, uid);
        if scoped_path.exists() {
            return Ok(read_categories_from_db_file(&scoped_path));
        }

        let legacy_path = db_file_path(&guard.data_dir, 0);
        if guard.active_uid == 0 {
            if let Some(conn) = guard.conn.as_ref() {
                if inspect_connection(conn).account_mid == Some(uid) {
                    return Ok(read_categories_from_conn(conn));
                }
            }
        } else if inspect_db_file(&legacy_path).and_then(|i| i.account_mid) == Some(uid) {
            return Ok(read_categories_from_db_file(&legacy_path));
        }
        Ok(Vec::new())
    }

    pub fn get_account_bundle(&self, uid: u64) -> Result<Option<AccountRawBundleRecord>, String> {
        if uid == 0 {
            return Ok(None);
        }
        let guard = self.inner.lock().map_err(|_| "数据库锁已损坏".to_string())?;
        if guard.active_uid == uid {
            return Ok(guard.conn.as_ref().map(read_bundle_from_conn));
        }

        let scoped_path = db_file_path(&guard.data_dir, uid);
        if scoped_path.exists() {
            return Ok(read_bundle_from_db_file(&scoped_path));
        }

        let legacy_path = db_file_path(&guard.data_dir, 0);
        if guard.active_uid == 0 {
            if let Some(conn) = guard.conn.as_ref() {
                if inspect_connection(conn).account_mid == Some(uid) {
                    return Ok(Some(read_bundle_from_conn(conn)));
                }
            }
        } else if inspect_db_file(&legacy_path).and_then(|i| i.account_mid) == Some(uid) {
            return Ok(read_bundle_from_db_file(&legacy_path));
        }
        Ok(None)
    }

    pub fn delete_account(&self, uid: u64) -> Result<(), String> {
        if uid == 0 {
            return Err("非法账号 UID：禁止删除默认库 (uid=0)".to_string());
        }
        let mut guard = self.inner.lock().map_err(|_| "数据库锁已损坏".to_string())?;
        let target_path = db_file_path(&guard.data_dir, uid);
        let legacy_path = db_file_path(&guard.data_dir, 0);

        if guard.active_uid == uid {
            if let Some(old_conn) = guard.conn.take() {
                let _ = old_conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                drop(old_conn);
            }

            let mut other_uids: Vec<(u64, u64)> = scan_scoped_db_uids(&guard.data_dir)
                .into_iter()
                .filter(|&id| id != uid)
                .map(|id| {
                    let mtime = file_mtime_ms(&db_file_path(&guard.data_dir, id));
                    (id, mtime)
                })
                .collect();
            other_uids.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            let next_uid = other_uids.first().map(|x| x.0).unwrap_or(0);

            remove_sqlite_files(&target_path)?;
            if inspect_db_file(&legacy_path).and_then(|i| i.account_mid) == Some(uid) {
                let _ = remove_sqlite_files(&legacy_path);
            }

            let next_conn = open_wal_connection(&db_file_path(&guard.data_dir, next_uid))?;
            guard.conn = Some(next_conn);
            guard.active_uid = next_uid;
            write_active_scope(&guard.data_dir, next_uid)?;
        } else {
            remove_sqlite_files(&target_path)?;
            if guard.active_uid != 0
                && inspect_db_file(&legacy_path).and_then(|i| i.account_mid) == Some(uid)
            {
                let _ = remove_sqlite_files(&legacy_path);
            }
        }
        Ok(())
    }
}

#[tauri::command]
pub fn db_get_active_scope(webview: Webview, db: State<'_, DbState>) -> Result<u64, String> {
    ensure_main_window(&webview)?;
    db.get_active_scope()
}

#[tauri::command]
pub fn db_switch_scope(webview: Webview, db: State<'_, DbState>, uid: u64) -> Result<(), String> {
    ensure_main_window(&webview)?;
    db.switch_scope(uid)
}

#[tauri::command]
pub fn db_list_accounts(
    webview: Webview,
    db: State<'_, DbState>,
) -> Result<Vec<StoredAccountEntry>, String> {
    ensure_main_window(&webview)?;
    db.list_accounts()
}

#[tauri::command]
pub fn db_get_account_categories(
    webview: Webview,
    db: State<'_, DbState>,
    uid: u64,
) -> Result<Vec<CategoryDefRecord>, String> {
    ensure_main_window(&webview)?;
    db.get_account_categories(uid)
}

#[tauri::command]
pub fn db_get_account_bundle(
    webview: Webview,
    db: State<'_, DbState>,
    uid: u64,
) -> Result<Option<AccountRawBundleRecord>, String> {
    ensure_main_window(&webview)?;
    db.get_account_bundle(uid)
}

#[tauri::command]
pub fn db_delete_account(webview: Webview, db: State<'_, DbState>, uid: u64) -> Result<(), String> {
    ensure_main_window(&webview)?;
    db.delete_account(uid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::SqlStatement;
    use serde_json::json;

    fn init_minimal_schema(state: &DbState) {
        state
            .batch(&[
                SqlStatement {
                    sql: "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)".into(),
                    params: vec![],
                },
                SqlStatement {
                    sql: "CREATE TABLE IF NOT EXISTS ups (mid INTEGER PRIMARY KEY, uname TEXT NOT NULL, fetched_at INTEGER NOT NULL, removed INTEGER NOT NULL DEFAULT 0)".into(),
                    params: vec![],
                },
                SqlStatement {
                    sql: "CREATE TABLE IF NOT EXISTS categories (idx INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, keywords_json TEXT NOT NULL)".into(),
                    params: vec![],
                },
            ])
            .expect("init schema");
    }

    #[test]
    fn migrates_legacy_db_isolates_scopes_reads_cross_categories_and_deletes_safely() {
        let dir = std::env::temp_dir().join(format!("bilifan-acct-{}", uuid::Uuid::new_v4()));
        let base_path = dir.join("bilifan.db");

        let state = DbState::open(&base_path).expect("open base");
        assert_eq!(state.get_active_scope().unwrap(), 0);
        init_minimal_schema(&state);
        state
            .batch(&[
                SqlStatement {
                    sql: "INSERT INTO meta (key, value_json) VALUES ('account', ?)".into(),
                    params: vec![json!(r#"{"mid":1001,"uname":"老账号A","face":"http://i0.hdslb.com/a.jpg"}"#)],
                },
                SqlStatement {
                    sql: "INSERT INTO ups (mid, uname, fetched_at, removed) VALUES (11, 'UP1', 5000, 0), (12, 'UP2', 6000, 1)".into(),
                    params: vec![],
                },
                SqlStatement {
                    sql: "INSERT INTO categories (name, keywords_json) VALUES ('游戏', ?)".into(),
                    params: vec![json!(r#"["单机","实况"]"#)],
                },
            ])
            .expect("seed legacy");

        state.switch_scope(1001).expect("switch 1001");
        assert_eq!(state.get_active_scope().unwrap(), 1001);
        assert!(dir.join("bilifan-1001.db").exists());
        let rows_1001 = state.select("SELECT mid FROM ups WHERE removed = 0", &[]).unwrap();
        assert_eq!(rows_1001.len(), 1);

        state.switch_scope(2002).expect("switch 2002");
        init_minimal_schema(&state);
        assert!(state.select("SELECT mid FROM ups", &[]).unwrap().is_empty());
        state
            .batch(&[SqlStatement {
                sql: "INSERT INTO meta (key, value_json) VALUES ('account', ?)".into(),
                params: vec![json!(r#"{"mid":2002,"uname":"新账号B","face":"//i1.hdslb.com/b.jpg"}"#)],
            }])
            .expect("seed 2002");

        // 在活跃库为 2002 时，无损只读获取 1001 库的分类标准且不改变当前活跃连接
        let cats_1001 = state.get_account_categories(1001).expect("read 1001 cats");
        assert_eq!(cats_1001.len(), 1);
        assert_eq!(cats_1001[0].name, "游戏");
        assert_eq!(cats_1001[0].keywords, vec!["单机".to_string(), "实况".to_string()]);
        let bundle_1001 = state.get_account_bundle(1001).expect("read 1001 bundle").expect("some bundle");
        assert_eq!(bundle_1001.ups.len(), 2);
        assert_eq!(bundle_1001.categories.len(), 1);
        assert_eq!(state.get_active_scope().unwrap(), 2002);

        drop(state);
        let reopened = DbState::open(&base_path).expect("reopen");
        assert_eq!(reopened.get_active_scope().unwrap(), 2002);
        assert_eq!(reopened.list_accounts().unwrap().len(), 2);

        assert!(reopened.delete_account(0).is_err());
        reopened.delete_account(2002).expect("delete active 2002");
        assert_eq!(reopened.get_active_scope().unwrap(), 1001);
        reopened.delete_account(1001).expect("delete last 1001");
        assert_eq!(reopened.get_active_scope().unwrap(), 0);
        assert!(reopened.list_accounts().unwrap().is_empty());

        drop(reopened);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_unattributed_legacy_db_with_ups_once() {
        let dir = std::env::temp_dir().join(format!("bilifan-unattr-{}", uuid::Uuid::new_v4()));
        let base_path = dir.join("bilifan.db");

        let state = DbState::open(&base_path).expect("open base");
        init_minimal_schema(&state);
        state
            .batch(&[SqlStatement {
                sql: "INSERT INTO ups (mid, uname, fetched_at, removed) VALUES (99, '未绑定旧UP', 8000, 0)".into(),
                params: vec![],
            }])
            .expect("seed ups without account");

        state.switch_scope(3003).expect("switch 3003");
        assert_eq!(state.select("SELECT mid FROM ups", &[]).unwrap().len(), 1);

        state.switch_scope(4004).expect("switch 4004");
        init_minimal_schema(&state);
        assert!(state.select("SELECT mid FROM ups", &[]).unwrap().is_empty());

        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

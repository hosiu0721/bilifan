use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone, Serialize)]
pub struct CategoryDefRecord {
    pub name: String,
    pub keywords: Vec<String>,
}

#[derive(Default)]
pub(crate) struct InspectedDbInfo {
    pub(crate) account_mid: Option<u64>,
    pub(crate) uname: String,
    pub(crate) face: String,
    pub(crate) active_ups: u64,
    pub(crate) total_ups: u64,
    pub(crate) max_ts: u64,
}

pub(crate) fn file_mtime_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn normalize_face_url(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    if let Some(rest) = s.strip_prefix("//") {
        return format!("https://{rest}");
    }
    if let Some(rest) = s.strip_prefix("http://") {
        return format!("https://{rest}");
    }
    if s.starts_with("https://") {
        return s.to_string();
    }
    String::new()
}

pub(crate) fn has_table(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
        [table],
        |_| Ok(true),
    )
    .unwrap_or(false)
}

pub(crate) fn open_readonly_connection(path: &Path) -> Option<Connection> {
    if !path.exists() {
        return None;
    }
    Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .or_else(|_| Connection::open(path))
    .ok()
}

pub(crate) fn inspect_connection(conn: &Connection) -> InspectedDbInfo {
    let mut info = InspectedDbInfo::default();
    if has_table(conn, "meta") {
        if let Ok(acc_str) = conn.query_row(
            "SELECT value_json FROM meta WHERE key = 'account'",
            [],
            |r| r.get::<_, String>(0),
        ) {
            if let Ok(val) = serde_json::from_str::<Value>(&acc_str) {
                if let Some(mid) = val.get("mid").and_then(|v| v.as_u64()).filter(|&m| m > 0) {
                    info.account_mid = Some(mid);
                }
                if let Some(uname) = val.get("uname").and_then(|v| v.as_str()) {
                    info.uname = uname.to_string();
                }
                if let Some(face) = val.get("face").and_then(|v| v.as_str()) {
                    info.face = normalize_face_url(face);
                }
            }
        }
        if let Ok(fm_str) = conn.query_row(
            "SELECT value_json FROM meta WHERE key = 'followingsMeta'",
            [],
            |r| r.get::<_, String>(0),
        ) {
            if let Ok(val) = serde_json::from_str::<Value>(&fm_str) {
                if let Some(ts) = val.get("ts").and_then(|v| v.as_u64()) {
                    info.max_ts = info.max_ts.max(ts);
                }
            }
        }
    }

    if has_table(conn, "ups") {
        info.total_ups = conn
            .query_row("SELECT COUNT(*) FROM ups", [], |r| r.get::<_, u64>(0))
            .unwrap_or(0);
        info.active_ups = conn
            .query_row(
                "SELECT COUNT(*) FROM ups WHERE removed = 0",
                [],
                |r| r.get::<_, u64>(0),
            )
            .unwrap_or(0);
        let max_fetched = conn
            .query_row(
                "SELECT COALESCE(MAX(fetched_at), 0) FROM ups",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0);
        if max_fetched > 0 {
            info.max_ts = info.max_ts.max(max_fetched as u64);
        }
    }
    info
}

pub(crate) fn inspect_db_file(path: &Path) -> Option<InspectedDbInfo> {
    let conn = open_readonly_connection(path)?;
    Some(inspect_connection(&conn))
}

pub(crate) fn read_categories_from_conn(conn: &Connection) -> Vec<CategoryDefRecord> {
    if !has_table(conn, "categories") {
        return Vec::new();
    }
    let Ok(mut stmt) = conn.prepare("SELECT name, keywords_json FROM categories ORDER BY idx ASC")
    else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    }) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in rows.flatten() {
        let (name, kw_json) = item;
        let keywords = serde_json::from_str::<Vec<String>>(&kw_json).unwrap_or_default();
        out.push(CategoryDefRecord { name, keywords });
    }
    out
}

pub(crate) fn read_categories_from_db_file(path: &Path) -> Vec<CategoryDefRecord> {
    let Some(conn) = open_readonly_connection(path) else {
        return Vec::new();
    };
    read_categories_from_conn(&conn)
}

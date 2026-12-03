use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone, Serialize)]
pub struct CategoryDefRecord {
    pub name: String,
    pub keywords: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RawUpExportRow {
    pub mid: i64,
    pub uname: String,
    pub face: String,
    pub sign: String,
    pub orig_tag: i64,
    pub special: i64,
    pub fans: Option<i64>,
    pub status: String,
    pub empty_kind: Option<String>,
    pub video_count: i64,
    pub tagged_count: i64,
    pub missing_tname: i64,
    pub has_pubdate: i64,
    pub latest_at: i64,
    pub fetched_at: i64,
    pub fetched_mode: Option<String>,
    pub fetched_tag_limit: Option<i64>,
    pub fetched_with_tname: Option<i64>,
    pub tids_json: Option<String>,
    pub tids_at: Option<i64>,
    pub error: Option<String>,
    pub error_code: Option<i64>,
    pub removed: i64,
    pub videos_json: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRawBundleRecord {
    pub account: Option<Value>,
    pub followings_meta: Option<Value>,
    pub ups: Vec<RawUpExportRow>,
    pub categories: Vec<CategoryDefRecord>,
    pub assignments: HashMap<String, Vec<String>>,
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

fn read_meta_json(conn: &Connection, key: &str) -> Option<Value> {
    if !has_table(conn, "meta") {
        return None;
    }
    let raw = conn
        .query_row("SELECT value_json FROM meta WHERE key = ?1", [key], |r| {
            r.get::<_, String>(0)
        })
        .ok()?;
    serde_json::from_str::<Value>(&raw).ok()
}

pub(crate) fn read_bundle_from_conn(conn: &Connection) -> AccountRawBundleRecord {
    let account = read_meta_json(conn, "account");
    let followings_meta = read_meta_json(conn, "followingsMeta");
    let categories = read_categories_from_conn(conn);

    let mut videos_map: HashMap<i64, String> = HashMap::new();
    if has_table(conn, "up_videos") {
        if let Ok(mut stmt) = conn.prepare("SELECT mid, videos_json FROM up_videos") {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))) {
                for (mid, vj) in rows.flatten() {
                    videos_map.insert(mid, vj);
                }
            }
        }
    }

    let mut ups = Vec::new();
    if has_table(conn, "ups") {
        if let Ok(mut stmt) = conn.prepare("SELECT * FROM ups") {
            let col_names: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
            let idx_of = |name: &str| col_names.iter().position(|c| c == name);
            let i_mid = idx_of("mid");
            let i_uname = idx_of("uname");
            let i_face = idx_of("face");
            let i_sign = idx_of("sign");
            let i_orig = idx_of("orig_tag");
            let i_spec = idx_of("special");
            let i_fans = idx_of("fans");
            let i_status = idx_of("status");
            let i_empty = idx_of("empty_kind");
            let i_vc = idx_of("video_count");
            let i_tc = idx_of("tagged_count");
            let i_mt = idx_of("missing_tname");
            let i_hp = idx_of("has_pubdate");
            let i_la = idx_of("latest_at");
            let i_fa = idx_of("fetched_at");
            let i_fm = idx_of("fetched_mode");
            let i_ftl = idx_of("fetched_tag_limit");
            let i_fwt = idx_of("fetched_with_tname");
            let i_tids = idx_of("tids_json");
            let i_tids_at = idx_of("tids_at");
            let i_err = idx_of("error");
            let i_err_c = idx_of("error_code");
            let i_rem = idx_of("removed");

            let get_str = |r: &rusqlite::Row<'_>, idx: Option<usize>| -> String {
                idx.and_then(|i| r.get::<_, Option<String>>(i).ok().flatten()).unwrap_or_default()
            };
            let get_opt_str = |r: &rusqlite::Row<'_>, idx: Option<usize>| -> Option<String> {
                idx.and_then(|i| r.get::<_, Option<String>>(i).ok().flatten())
            };
            let get_i64 = |r: &rusqlite::Row<'_>, idx: Option<usize>| -> i64 {
                idx.and_then(|i| r.get::<_, Option<i64>>(i).ok().flatten()).unwrap_or(0)
            };
            let get_opt_i64 = |r: &rusqlite::Row<'_>, idx: Option<usize>| -> Option<i64> {
                idx.and_then(|i| r.get::<_, Option<i64>>(i).ok().flatten())
            };

            if let Ok(rows) = stmt.query_map([], |r| {
                let mid = get_i64(r, i_mid);
                Ok(RawUpExportRow {
                    mid,
                    uname: get_str(r, i_uname),
                    face: get_str(r, i_face),
                    sign: get_str(r, i_sign),
                    orig_tag: get_i64(r, i_orig),
                    special: get_i64(r, i_spec),
                    fans: get_opt_i64(r, i_fans),
                    status: {
                        let s = get_str(r, i_status);
                        if s.is_empty() { "pending".to_string() } else { s }
                    },
                    empty_kind: get_opt_str(r, i_empty),
                    video_count: get_i64(r, i_vc),
                    tagged_count: get_i64(r, i_tc),
                    missing_tname: get_i64(r, i_mt),
                    has_pubdate: get_i64(r, i_hp),
                    latest_at: get_i64(r, i_la),
                    fetched_at: get_i64(r, i_fa),
                    fetched_mode: get_opt_str(r, i_fm),
                    fetched_tag_limit: get_opt_i64(r, i_ftl),
                    fetched_with_tname: get_opt_i64(r, i_fwt),
                    tids_json: get_opt_str(r, i_tids),
                    tids_at: get_opt_i64(r, i_tids_at),
                    error: get_opt_str(r, i_err),
                    error_code: get_opt_i64(r, i_err_c),
                    removed: get_i64(r, i_rem),
                    videos_json: videos_map.get(&mid).cloned(),
                })
            }) {
                ups.extend(rows.flatten());
            }
        }
    }

    let mut assignments = HashMap::new();
    if has_table(conn, "assignments") {
        if let Ok(mut stmt) = conn.prepare("SELECT mid, categories_json FROM assignments") {
            if let Ok(rows) =
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            {
                for (mid, cj) in rows.flatten() {
                    if let Ok(cats) = serde_json::from_str::<Vec<String>>(&cj) {
                        if !cats.is_empty() {
                            assignments.insert(mid, cats);
                        }
                    }
                }
            }
        }
    }

    AccountRawBundleRecord {
        account,
        followings_meta,
        ups,
        categories,
        assignments,
    }
}

pub(crate) fn read_bundle_from_db_file(path: &Path) -> Option<AccountRawBundleRecord> {
    let conn = open_readonly_connection(path)?;
    Some(read_bundle_from_conn(&conn))
}

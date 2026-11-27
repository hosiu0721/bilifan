use crate::db::ensure_main_window;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::Webview;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyStoreInfo {
    pub found: bool,
    pub path: Option<String>,
    pub up_count: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyBundlePayload {
    pub bundle: Value,
    pub path: String,
}

fn default_legacy_dir() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("BF_LEGACY_DATA") {
        let p = PathBuf::from(custom.trim());
        if !p.as_os_str().is_empty() {
            return Some(p);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return Some(PathBuf::from(appdata).join("BiliFollowing").join("data"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return Some(
                PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join("BiliFollowing")
                    .join("data"),
            );
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            return Some(PathBuf::from(xdg).join("BiliFollowing").join("data"));
        }
        if let Ok(home) = std::env::var("HOME") {
            return Some(
                PathBuf::from(home)
                    .join(".config")
                    .join("BiliFollowing")
                    .join("data"),
            );
        }
    }
    None
}

fn serialize_orig_tag(orig_tag: i64, special: bool) -> Vec<i64> {
    let mut tags = Vec::new();
    if orig_tag > 0 {
        tags.push(orig_tag);
    }
    if special || orig_tag == -10 {
        tags.push(-10);
    }
    tags
}

fn parse_orig_tag(raw: Option<&Value>) -> (i64, bool) {
    match raw {
        Some(Value::Array(arr)) => {
            let first = arr.first().and_then(|v| v.as_i64()).unwrap_or(0);
            let special = arr.iter().any(|v| v.as_i64() == Some(-10));
            (first, special)
        }
        Some(Value::Number(n)) => {
            let id = n.as_i64().unwrap_or(0);
            (id, id == -10)
        }
        _ => (0, false),
    }
}

/// 只读扫描指定目录中的旧版 db.json，返回发现状态与 UP 数量
pub fn detect_legacy_in_dir(dir: &Path) -> LegacyStoreInfo {
    let db_file = dir.join("db.json");
    let Ok(text) = fs::read_to_string(&db_file) else {
        return LegacyStoreInfo {
            found: false,
            path: None,
            up_count: None,
        };
    };
    let Ok(root) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) else {
        return LegacyStoreInfo {
            found: false,
            path: None,
            up_count: None,
        };
    };
    let count = match root.get("ups") {
        Some(Value::Object(m)) => m.len(),
        Some(Value::Array(a)) => a.len(),
        _ => 0,
    };
    if count == 0 {
        return LegacyStoreInfo {
            found: false,
            path: None,
            up_count: None,
        };
    }
    LegacyStoreInfo {
        found: true,
        path: Some(db_file.to_string_lossy().into_owned()),
        up_count: Some(count),
    }
}

/// 只读加载旧版 Electron 数据目录（兼容 v2 内嵌视频与 v3/v4 外置 videos/<mid>.json）并输出标准 bilifan/1 数据包
pub fn load_legacy_bundle_from_dir(dir: &Path) -> Result<Option<LegacyBundlePayload>, String> {
    let db_file = dir.join("db.json");
    if !db_file.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(&db_file).map_err(|e| format!("读取旧版 db.json 失败: {e}"))?;
    let root: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("解析旧版 db.json 失败: {e}"))?;
    let videos_dir = dir.join("videos");

    let raw_ups: Vec<&Value> = match root.get("ups") {
        Some(Value::Object(map)) => map.values().collect(),
        Some(Value::Array(arr)) => arr.iter().collect(),
        _ => Vec::new(),
    };

    let mut ups_out = Vec::with_capacity(raw_ups.len());
    let mut followings_list = Vec::with_capacity(raw_ups.len());

    for item in raw_ups {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let mid = obj
            .get("mid")
            .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok()))
            .unwrap_or(0);
        if mid <= 0 {
            continue;
        }

        let mut merged: Map<String, Value> = obj.clone();
        let mut videos = obj
            .get("videos")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if videos.is_empty() {
            let shard = videos_dir.join(format!("{mid}.json"));
            if let Ok(shard_text) = fs::read_to_string(&shard) {
                if let Ok(Value::Array(ext)) =
                    serde_json::from_str::<Value>(shard_text.trim_start_matches('\u{feff}'))
                {
                    videos = ext;
                }
            }
        }

        let (orig_tag, special) =
            if obj.contains_key("origTag") || obj.contains_key("special") {
                let ot = obj.get("origTag").and_then(|v| v.as_i64()).unwrap_or(0);
                let sp = obj.get("special").and_then(|v| v.as_bool()).unwrap_or(false) || ot == -10;
                (ot, sp)
            } else {
                parse_orig_tag(obj.get("tag"))
            };

        merged.insert("mid".into(), json!(mid));
        merged.insert("origTag".into(), json!(orig_tag));
        merged.insert("special".into(), json!(special));
        merged.insert("videos".into(), Value::Array(videos));

        let removed = obj.get("removed").and_then(|v| v.as_bool()).unwrap_or(false);
        if !removed {
            followings_list.push(json!({
                "mid": mid,
                "uname": obj.get("uname").and_then(|v| v.as_str()).unwrap_or(""),
                "face": obj.get("face").and_then(|v| v.as_str()).unwrap_or(""),
                "sign": obj.get("sign").and_then(|v| v.as_str()).unwrap_or(""),
                "mtime": 0,
                "tag": serialize_orig_tag(orig_tag, special),
            }));
        }
        ups_out.push(Value::Object(merged));
    }

    let f_meta = root.get("followings");
    let followings = json!({
        "total": f_meta.and_then(|f| f.get("total")).and_then(|v| v.as_u64()).unwrap_or(followings_list.len() as u64),
        "pages": f_meta.and_then(|f| f.get("pages")).and_then(|v| v.as_u64()).unwrap_or(1),
        "ts": f_meta.and_then(|f| f.get("ts")).and_then(|v| v.as_u64()).unwrap_or(0),
        "list": followings_list,
    });

    let categories = root
        .get("categories")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let assignments = root
        .get("assignments")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    let bundle = json!({
        "schema": "bilifan/1",
        "exportedAt": "1970-01-01T00:00:00.000Z",
        "source": "legacy-electron",
        "account": root.get("account").cloned().unwrap_or(Value::Null),
        "followings": followings,
        "ups": ups_out,
        "categories": categories,
        "assignments": assignments,
    });

    Ok(Some(LegacyBundlePayload {
        bundle,
        path: db_file.to_string_lossy().into_owned(),
    }))
}

#[tauri::command]
pub fn detect_legacy_store(webview: Webview) -> Result<LegacyStoreInfo, String> {
    ensure_main_window(&webview)?;
    let Some(dir) = default_legacy_dir() else {
        return Ok(LegacyStoreInfo {
            found: false,
            path: None,
            up_count: None,
        });
    };
    Ok(detect_legacy_in_dir(&dir))
}

#[tauri::command]
pub fn load_legacy_bundle(webview: Webview) -> Result<Option<LegacyBundlePayload>, String> {
    ensure_main_window(&webview)?;
    let Some(dir) = default_legacy_dir() else {
        return Ok(None);
    };
    load_legacy_bundle_from_dir(&dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_v4_shards_and_preserves_original_files_readonly() {
        let dir = std::env::temp_dir().join(format!("bilifan-legacy-rs-{}", uuid::Uuid::new_v4()));
        let vids = dir.join("videos");
        fs::create_dir_all(&vids).unwrap();

        let db_str = json!({
            "schemaVersion": 4,
            "account": { "mid": 1, "uname": "old", "face": "" },
            "followings": { "total": 1, "pages": 1, "ts": 12345 },
            "ups": {
                "501": {
                    "mid": 501,
                    "uname": "分片测试",
                    "face": "",
                    "sign": "hi",
                    "origTag": 66,
                    "special": true,
                    "status": "ok",
                    "videoCount": 1,
                    "fetchedAt": 12346
                }
            },
            "categories": [{ "name": "科技", "keywords": ["数码"] }],
            "assignments": { "501": ["科技"] }
        })
        .to_string();
        let vid_str = json!([{
            "bvid": "BV1legacy",
            "title": "评测",
            "play": 10,
            "pubdate": 1700000000,
            "tname": "科技",
            "source": "hot",
            "tags": ["数码"]
        }])
        .to_string();

        fs::write(dir.join("db.json"), &db_str).unwrap();
        fs::write(vids.join("501.json"), &vid_str).unwrap();

        let info = detect_legacy_in_dir(&dir);
        assert!(info.found);
        assert_eq!(info.up_count, Some(1));

        let payload = load_legacy_bundle_from_dir(&dir).unwrap().unwrap();
        assert_eq!(payload.bundle["schema"], "bilifan/1");
        assert_eq!(payload.bundle["ups"][0]["videos"][0]["bvid"], "BV1legacy");
        assert_eq!(payload.bundle["followings"]["list"][0]["tag"], json!([66, -10]));

        // 确认旧文件零改动
        assert_eq!(fs::read_to_string(dir.join("db.json")).unwrap(), db_str);
        assert_eq!(fs::read_to_string(vids.join("501.json")).unwrap(), vid_str);

        let _ = fs::remove_dir_all(&dir);
    }
}

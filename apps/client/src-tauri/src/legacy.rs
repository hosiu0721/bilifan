use crate::db::ensure_main_window;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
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

/// M3-8：Rust 侧仅做纯粹只读文件读取，数据归一化与 bilifan/1 组装统一由前端 legacy-adapter.ts 完成
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRawPayload {
    pub raw_db: Value,
    pub external_videos: HashMap<String, Vec<Value>>,
    pub path: String,
}

fn default_legacy_dir() -> Option<PathBuf> {
    #[cfg(target_os = "android")]
    {
        return None;
    }
    #[cfg(not(target_os = "android"))]
    {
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
}

fn parse_json_strip_bom(text: &str) -> Result<Value, serde_json::Error> {
    serde_json::from_str(text.trim_start_matches('\u{feff}'))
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
    let Ok(root) = parse_json_strip_bom(&text) else {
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

/// 只读加载旧版 db.json 及外置 videos/<mid>.json 分片（绝不写原目录），交由前端统一转换
pub fn read_legacy_raw_from_dir(dir: &Path) -> Result<Option<LegacyRawPayload>, String> {
    let db_file = dir.join("db.json");
    if !db_file.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(&db_file).map_err(|e| format!("读取旧版 db.json 失败: {e}"))?;
    let root = parse_json_strip_bom(&text).map_err(|e| format!("解析旧版 db.json 失败: {e}"))?;
    let videos_dir = dir.join("videos");

    let raw_ups: Vec<&Value> = match root.get("ups") {
        Some(Value::Object(map)) => map.values().collect(),
        Some(Value::Array(arr)) => arr.iter().collect(),
        _ => Vec::new(),
    };

    let mut external_videos: HashMap<String, Vec<Value>> = HashMap::new();
    for item in raw_ups {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let has_inline = obj
            .get("videos")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        if has_inline {
            continue;
        }
        let mid = obj
            .get("mid")
            .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok()))
            .unwrap_or(0);
        if mid <= 0 {
            continue;
        }
        let shard = videos_dir.join(format!("{mid}.json"));
        if let Ok(shard_text) = fs::read_to_string(&shard) {
            if let Ok(Value::Array(ext)) = parse_json_strip_bom(&shard_text) {
                if !ext.is_empty() {
                    external_videos.insert(mid.to_string(), ext);
                }
            }
        }
    }

    Ok(Some(LegacyRawPayload {
        raw_db: root,
        external_videos,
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
pub fn load_legacy_bundle(webview: Webview) -> Result<Option<LegacyRawPayload>, String> {
    ensure_main_window(&webview)?;
    let Some(dir) = default_legacy_dir() else {
        return Ok(None);
    };
    read_legacy_raw_from_dir(&dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_v4_shards_with_bom_and_preserves_original_files_readonly() {
        let dir = std::env::temp_dir().join(format!("bilifan-legacy-rs-{}", uuid::Uuid::new_v4()));
        let vids = dir.join("videos");
        fs::create_dir_all(&vids).unwrap();

        let db_str = format!(
            "\u{feff}{}",
            json!({
                "schemaVersion": 4,
                "account": { "mid": 1, "uname": "old", "face": "" },
                "followings": { "total": 1, "pages": 1, "ts": 12345 },
                "ups": {
                    "501": {
                        "mid": 501,
                        "uname": "分片测试",
                        "origTag": "66",
                        "special": true,
                        "status": "ok",
                        "videoCount": 1
                    }
                },
                "categories": [{ "name": "科技" }],
                "assignments": { "501": ["科技"] }
            })
        );
        let vid_str = json!([{ "bvid": "BV1legacy", "title": "评测" }]).to_string();

        fs::write(dir.join("db.json"), &db_str).unwrap();
        fs::write(vids.join("501.json"), &vid_str).unwrap();

        let info = detect_legacy_in_dir(&dir);
        assert!(info.found);
        assert_eq!(info.up_count, Some(1));

        let payload = read_legacy_raw_from_dir(&dir).unwrap().unwrap();
        assert_eq!(payload.raw_db["ups"]["501"]["uname"], "分片测试");
        assert_eq!(payload.external_videos["501"][0]["bvid"], "BV1legacy");

        // 确认旧文件零改动
        assert_eq!(fs::read_to_string(dir.join("db.json")).unwrap(), db_str);
        assert_eq!(fs::read_to_string(vids.join("501.json")).unwrap(), vid_str);

        let _ = fs::remove_dir_all(&dir);
    }
}

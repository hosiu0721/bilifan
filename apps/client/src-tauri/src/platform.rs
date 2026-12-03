use crate::db::ensure_main_window;
use serde::{Deserialize, Serialize};
use std::path::{Component, Path};
use tauri::Webview;
use url::Url;

#[cfg(target_os = "android")]
use tauri::AppHandle;
#[cfg(target_os = "android")]
use tauri_plugin_bili_mobile::BiliMobileExt;

#[derive(Debug, Serialize)]
pub struct SaveFileResult {
    pub canceled: bool,
    pub path: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct BatchTextFile {
    pub filename: String,
    pub content: String,
}

#[derive(Debug, Serialize)]
pub struct SaveBatchResult {
    pub canceled: bool,
    pub dir: Option<String>,
    pub count: usize,
}

#[derive(Debug, Serialize)]
pub struct OpenJsonResult {
    pub canceled: bool,
    pub text: Option<String>,
    pub filename: Option<String>,
}

pub fn is_safe_external_url(raw: &str) -> bool {
    match Url::parse(raw) {
        Ok(u) => matches!(u.scheme(), "http" | "https"),
        Err(_) => false,
    }
}

/// 严格校验单文件名：非空、不含路径分隔符、`..`、`:`、Windows 非法字符或控制字符
pub fn validate_safe_filename(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed != raw {
        return Err("文件名不能为空或包含首尾空白".to_string());
    }
    if trimmed == "." || trimmed.contains("..") {
        return Err(format!("非法文件名（禁止相对路径跳转）: {raw}"));
    }
    if trimmed.ends_with('.') {
        return Err(format!("非法文件名（禁止以句点结尾）: {raw}"));
    }
    if trimmed.chars().any(|c| {
        matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*') || c.is_control()
    }) {
        return Err(format!("文件名包含非法或控制字符: {raw}"));
    }
    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(trimmed),
        _ => Err(format!("文件名必须为单层合法文件名: {raw}")),
    }
}

/// 零依赖标准 Base64 解码器（支持空白跳过与标准 `=` 填充校验）
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let filtered: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if filtered.is_empty() {
        return Ok(Vec::new());
    }
    if filtered.len() % 4 != 0 {
        return Err("Base64 长度非法（必须为 4 的倍数）".to_string());
    }

    let mut out = Vec::with_capacity(filtered.len() / 4 * 3);
    let chunks = filtered.chunks_exact(4);
    let total_chunks = chunks.len();

    for (idx, chunk) in chunks.enumerate() {
        let is_last = idx + 1 == total_chunks;
        let pad = if chunk[3] == b'=' {
            if !is_last {
                return Err("Base64 填充符 '=' 仅允许出现在末尾".to_string());
            }
            if chunk[2] == b'=' {
                2
            } else {
                1
            }
        } else {
            if chunk[2] == b'=' {
                return Err("Base64 填充格式非法".to_string());
            }
            0
        };

        let a = val(chunk[0]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
        let b = val(chunk[1]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
        out.push((a << 2) | (b >> 4));

        if pad < 2 {
            let c = val(chunk[2]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
            out.push((b << 4) | (c >> 2));
            if pad == 0 {
                let d = val(chunk[3]).ok_or_else(|| "Base64 包含非法字符".to_string())?;
                out.push((c << 6) | d);
            }
        }
    }

    Ok(out)
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn open_external_url(webview: Webview, url: String) -> Result<(), String> {
    ensure_main_window(&webview)?;
    if !is_safe_external_url(&url) {
        return Err("仅允许打开 http/https 外部链接".to_string());
    }
    open::that(&url).map_err(|e| format!("打开外部链接失败: {e}"))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn open_external_url(
    webview: Webview,
    app: AppHandle,
    url: String,
) -> Result<(), String> {
    ensure_main_window(&webview)?;
    if !is_safe_external_url(&url) {
        return Err("仅允许打开 http/https 外部链接".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || app.bili_mobile().open_external_url(url))
        .await
        .map_err(|e| format!("打开外部链接任务中断: {e}"))?
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn save_text_file(
    webview: Webview,
    filename: String,
    content: String,
) -> Result<SaveFileResult, String> {
    ensure_main_window(&webview)?;
    let mut dialog = rfd::AsyncFileDialog::new().set_file_name(&filename);
    if filename.ends_with(".csv") {
        dialog = dialog.add_filter("CSV 表格", &["csv"]);
    } else if filename.ends_with(".json") {
        dialog = dialog.add_filter("JSON 数据", &["json"]);
    } else if filename.ends_with(".log") {
        dialog = dialog.add_filter("诊断日志", &["log", "txt"]);
    }
    let Some(handle) = dialog.save_file().await else {
        return Ok(SaveFileResult {
            canceled: true,
            path: None,
        });
    };
    let path = handle.path().to_path_buf();
    std::fs::write(&path, content.as_bytes()).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(SaveFileResult {
        canceled: false,
        path: Some(path.to_string_lossy().into_owned()),
    })
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn save_text_file(
    webview: Webview,
    app: AppHandle,
    filename: String,
    content: String,
) -> Result<SaveFileResult, String> {
    ensure_main_window(&webview)?;
    let res = tauri::async_runtime::spawn_blocking(move || {
        app.bili_mobile().save_text_file(filename, content)
    })
    .await
    .map_err(|e| format!("保存文件任务中断: {e}"))??;
    Ok(SaveFileResult {
        canceled: res.canceled,
        path: res.path,
    })
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn save_binary_file(
    webview: Webview,
    filename: String,
    data_base64: String,
) -> Result<SaveFileResult, String> {
    ensure_main_window(&webview)?;
    let bytes = decode_base64(&data_base64)?;
    let mut dialog = rfd::AsyncFileDialog::new().set_file_name(&filename);
    let lower = filename.to_ascii_lowercase();
    if lower.ends_with(".zip") {
        dialog = dialog.add_filter("ZIP 压缩包", &["zip"]);
    } else if lower.ends_with(".json") {
        dialog = dialog.add_filter("JSON 数据", &["json"]);
    } else if lower.ends_with(".csv") {
        dialog = dialog.add_filter("CSV 表格", &["csv"]);
    }
    let Some(handle) = dialog.save_file().await else {
        return Ok(SaveFileResult {
            canceled: true,
            path: None,
        });
    };
    let path = handle.path().to_path_buf();
    std::fs::write(&path, &bytes).map_err(|e| format!("写入二进制文件失败: {e}"))?;
    Ok(SaveFileResult {
        canceled: false,
        path: Some(path.to_string_lossy().into_owned()),
    })
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn save_binary_file(
    webview: Webview,
    app: AppHandle,
    filename: String,
    data_base64: String,
) -> Result<SaveFileResult, String> {
    ensure_main_window(&webview)?;
    let _ = decode_base64(&data_base64)?;
    let res = tauri::async_runtime::spawn_blocking(move || {
        app.bili_mobile().save_binary_file(filename, data_base64)
    })
    .await
    .map_err(|e| format!("保存二进制文件任务中断: {e}"))??;
    Ok(SaveFileResult {
        canceled: res.canceled,
        path: res.path,
    })
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn save_batch_files(
    webview: Webview,
    files: Vec<BatchTextFile>,
) -> Result<SaveBatchResult, String> {
    ensure_main_window(&webview)?;
    if files.is_empty() {
        return Ok(SaveBatchResult {
            canceled: false,
            dir: None,
            count: 0,
        });
    }
    for item in &files {
        validate_safe_filename(&item.filename)?;
    }

    let Some(folder) = rfd::AsyncFileDialog::new().pick_folder().await else {
        return Ok(SaveBatchResult {
            canceled: true,
            dir: None,
            count: 0,
        });
    };
    let dir_path = folder.path().to_path_buf();
    for item in &files {
        let safe_name = validate_safe_filename(&item.filename)?;
        let dest = dir_path.join(safe_name);
        std::fs::write(&dest, item.content.as_bytes())
            .map_err(|e| format!("写入文件 {safe_name} 失败: {e}"))?;
    }

    Ok(SaveBatchResult {
        canceled: false,
        dir: Some(dir_path.to_string_lossy().into_owned()),
        count: files.len(),
    })
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn save_batch_files(
    webview: Webview,
    _files: Vec<BatchTextFile>,
) -> Result<SaveBatchResult, String> {
    ensure_main_window(&webview)?;
    Err("Android 端暂不支持目录批量直存，请使用 ZIP 打包导出".to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn open_json_file(webview: Webview) -> Result<OpenJsonResult, String> {
    ensure_main_window(&webview)?;
    let Some(handle) = rfd::AsyncFileDialog::new()
        .add_filter("JSON 数据包", &["json"])
        .pick_file()
        .await
    else {
        return Ok(OpenJsonResult {
            canceled: true,
            text: None,
            filename: None,
        });
    };
    let path = handle.path().to_path_buf();
    let text = std::fs::read_to_string(&path).map_err(|e| format!("读取文件失败: {e}"))?;
    let filename = path.file_name().map(|s| s.to_string_lossy().into_owned());
    Ok(OpenJsonResult {
        canceled: false,
        text: Some(text),
        filename,
    })
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn open_json_file(webview: Webview, app: AppHandle) -> Result<OpenJsonResult, String> {
    ensure_main_window(&webview)?;
    let res = tauri::async_runtime::spawn_blocking(move || app.bili_mobile().open_json_file())
        .await
        .map_err(|e| format!("读取 JSON 任务中断: {e}"))??;
    Ok(OpenJsonResult {
        canceled: res.canceled,
        text: res.text,
        filename: res.filename,
    })
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn set_keep_awake(webview: Webview, enabled: bool) -> Result<(), String> {
    ensure_main_window(&webview)?;
    let _ = enabled;
    Ok(())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn set_keep_awake(
    webview: Webview,
    app: AppHandle,
    enabled: bool,
) -> Result<(), String> {
    ensure_main_window(&webview)?;
    tauri::async_runtime::spawn_blocking(move || app.bili_mobile().set_keep_awake(enabled))
        .await
        .map_err(|e| format!("屏幕常亮任务中断: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_url_blocks_non_http_schemes() {
        assert!(is_safe_external_url("https://space.bilibili.com/123"));
        assert!(is_safe_external_url("http://example.com"));
        assert!(!is_safe_external_url("file:///C:/Windows/system32/cmd.exe"));
        assert!(!is_safe_external_url("javascript:alert(1)"));
    }

    #[test]
    fn batch_filename_validator_blocks_path_traversal_and_illegal_chars() {
        assert!(validate_safe_filename("bilifan-uid1001-2026-12-03_19-00-00-p1.json").is_ok());
        assert!(validate_safe_filename("B站关注备份_第1包.json").is_ok());

        for bad in [
            "",
            "   ",
            ".",
            "..",
            "../evil.json",
            "..\\evil.json",
            "sub/file.json",
            "sub\\file.json",
            "C:evil.json",
            "2026-12-03T12:00:00.json",
            "bad\0name.json",
            "bad\nname.json",
            "trailing.",
        ] {
            assert!(
                validate_safe_filename(bad).is_err(),
                "应当拦截危险或非法文件名: {bad:?}"
            );
        }
    }

    #[test]
    fn base64_decoder_roundtrips_binary_and_rejects_corrupt_input() {
        assert_eq!(decode_base64("").unwrap(), Vec::<u8>::new());
        assert_eq!(decode_base64("Zg==").unwrap(), b"f");
        assert_eq!(decode_base64("Zm8=").unwrap(), b"fo");
        assert_eq!(decode_base64("Zm9v").unwrap(), b"foo");
        assert_eq!(decode_base64("UEsDBBQAAAA=").unwrap(), b"PK\x03\x04\x14\x00\x00\x00");

        assert!(decode_base64("abc").is_err());
        assert!(decode_base64("Zm=v").is_err());
        assert!(decode_base64("Zm9$").is_err());
    }
}

use crate::db::ensure_main_window;
use serde::Serialize;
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
}

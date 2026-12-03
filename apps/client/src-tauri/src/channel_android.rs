use crate::channel_policy::{
    build_mobile_init_script, can_replay_command, is_allowed_channel_url, RAW_INPAGE_BUNDLE,
};
use crate::db::ensure_main_window;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, State, Webview};
use tauri_plugin_bili_mobile::models::{MobileDispatchPayload, MobileInitPayload};
use tauri_plugin_bili_mobile::BiliMobileExt;
use url::Url;
use uuid::Uuid;

pub struct ChannelState {
    lifecycle_lock: tokio::sync::Mutex<()>,
}

impl Default for ChannelState {
    fn default() -> Self {
        Self {
            lifecycle_lock: tokio::sync::Mutex::new(()),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginResult {
    pub logged_in: bool,
    pub mid: Option<u64>,
}

fn cmd_timeout_ms(cmd: &str) -> u64 {
    match cmd {
        "ping" | "whoami" => 6_000,
        "diag" => 45_000,
        "upVideos" | "fillUp" => 35_000,
        "createGroup" | "setGroup" | "followUser" => 20_000,
        _ => 25_000,
    }
}

async fn ensure_mobile_channel_locked(app: &AppHandle, target_url: &str) -> Result<(), String> {
    let parsed = Url::parse(target_url).map_err(|e| format!("无效目标地址: {e}"))?;
    if !is_allowed_channel_url(&parsed) {
        return Err("目标地址不在隐藏通道 HTTPS 白名单内".to_string());
    }
    let call_nonce = Uuid::new_v4().simple().to_string();
    let reply_secret = Uuid::new_v4().simple().to_string();
    let init_script = build_mobile_init_script(RAW_INPAGE_BUNDLE, &call_nonce, &reply_secret)?;
    let payload = MobileInitPayload {
        target_url: parsed.to_string(),
        init_script,
        call_nonce,
        reply_secret,
    };
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || app_clone.bili_mobile().ensure_channel(payload))
        .await
        .map_err(|e| format!("通道初始化任务中断: {e}"))?
}

async fn close_mobile_channel_locked(app: &AppHandle) -> Result<(), String> {
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || app_clone.bili_mobile().close_channel())
        .await
        .map_err(|e| format!("通道关闭任务中断: {e}"))?
}

async fn dispatch_mobile_once(app: &AppHandle, cmd: &str, args: Value) -> Result<Value, String> {
    let payload = MobileDispatchPayload {
        cmd: cmd.to_string(),
        args,
        timeout_ms: cmd_timeout_ms(cmd),
    };
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || app_clone.bili_mobile().dispatch_once(payload))
        .await
        .map_err(|e| format!("通道指令任务中断: {e}"))?
}

#[tauri::command]
pub async fn channel_call(
    webview: Webview,
    app: AppHandle,
    state: State<'_, ChannelState>,
    cmd: String,
    args: Option<Value>,
) -> Result<Value, String> {
    ensure_main_window(&webview)?;
    let arg_val = args.unwrap_or_else(|| json!({}));
    {
        let _life = state.lifecycle_lock.lock().await;
        ensure_mobile_channel_locked(&app, "https://www.bilibili.com/").await?;
    }

    // 严格遵循 can_replay_command：createGroup / setGroup 及不可重试码一律单次执行，绝不重放
    let resp = dispatch_mobile_once(&app, &cmd, arg_val.clone()).await?;
    if resp.get("ok").and_then(|v| v.as_bool()) == Some(true) {
        return Ok(resp);
    }
    let code = resp
        .pointer("/error/code")
        .and_then(|v| v.as_i64())
        .unwrap_or(-1);
    if !can_replay_command(&cmd, code) {
        return Ok(resp);
    }

    {
        let _life = state.lifecycle_lock.lock().await;
        let _ = close_mobile_channel_locked(&app).await;
        ensure_mobile_channel_locked(&app, "https://www.bilibili.com/").await?;
    }
    dispatch_mobile_once(&app, &cmd, arg_val).await
}

#[tauri::command]
pub fn bf_channel_reply(
    _webview: Webview,
    _state: State<'_, ChannelState>,
    _req_id: String,
    _reply_secret: String,
    _payload: Value,
) -> Result<(), String> {
    Err("Android 端不开放桌面远端回包命令".to_string())
}

#[tauri::command]
pub async fn channel_reset(
    webview: Webview,
    app: AppHandle,
    state: State<'_, ChannelState>,
) -> Result<(), String> {
    ensure_main_window(&webview)?;
    let _life = state.lifecycle_lock.lock().await;
    let _ = close_mobile_channel_locked(&app).await;
    ensure_mobile_channel_locked(&app, "https://www.bilibili.com/").await
}

#[tauri::command]
pub async fn channel_switch(
    webview: Webview,
    app: AppHandle,
    state: State<'_, ChannelState>,
    mid: Option<u64>,
) -> Result<(), String> {
    ensure_main_window(&webview)?;
    let target = match mid {
        Some(id) if id > 0 => format!("https://space.bilibili.com/{id}"),
        _ => "https://www.bilibili.com/".to_string(),
    };
    let _life = state.lifecycle_lock.lock().await;
    let _ = close_mobile_channel_locked(&app).await;
    ensure_mobile_channel_locked(&app, &target).await
}

#[tauri::command]
pub async fn channel_close(
    webview: Webview,
    app: AppHandle,
    state: State<'_, ChannelState>,
) -> Result<(), String> {
    ensure_main_window(&webview)?;
    let _life = state.lifecycle_lock.lock().await;
    close_mobile_channel_locked(&app).await
}

#[tauri::command]
pub async fn open_bili_login(
    webview: Webview,
    app: AppHandle,
    state: State<'_, ChannelState>,
    clear_session: Option<bool>,
) -> Result<LoginResult, String> {
    ensure_main_window(&webview)?;
    let clear = clear_session.unwrap_or(false);
    if clear {
        let _life = state.lifecycle_lock.lock().await;
        let _ = close_mobile_channel_locked(&app).await;
    }

    let app_clone = app.clone();
    let res = tauri::async_runtime::spawn_blocking(move || app_clone.bili_mobile().open_login(clear))
        .await
        .map_err(|e| format!("登录任务中断: {e}"))??;

    if res.should_reset_channel {
        let _life = state.lifecycle_lock.lock().await;
        let _ = close_mobile_channel_locked(&app).await;
    }

    Ok(LoginResult {
        logged_in: res.logged_in,
        mid: res.mid,
    })
}

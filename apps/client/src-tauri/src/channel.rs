use crate::db::ensure_main_window;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, State, Webview, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::oneshot;
use url::Url;
use uuid::Uuid;

const RAW_INPAGE_BUNDLE: &str =
    include_str!("../../../../packages/core/dist/inpage-bundle.iife.js");
const NONCE_PLACEHOLDER: &str = "__BF_NONCE__";
const CHANNEL_LABEL: &str = "bili-channel";
const LOGIN_LABEL: &str = "bili-login";

pub struct ChannelState {
    inner: Mutex<ChannelInner>,
}

struct ChannelInner {
    call_nonce: String,
    reply_secret: String,
    pending: HashMap<String, oneshot::Sender<Value>>,
}

impl Default for ChannelState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(ChannelInner {
                call_nonce: String::new(),
                reply_secret: String::new(),
                pending: HashMap::new(),
            }),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginResult {
    pub logged_in: bool,
    pub mid: Option<u64>,
}

/// 严格 URL 白名单：仅允许 https://bilibili.com 与 https://*.bilibili.com
pub fn is_allowed_bili_url(url: &Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    match url.host_str() {
        Some(host) => {
            let h = host.to_ascii_lowercase();
            h == "bilibili.com" || h.ends_with(".bilibili.com")
        }
        None => false,
    }
}

/// 与 @bilifan/core retry-policy.ts 保持一致：写命令绝不重放
pub fn can_replay_command(cmd: &str, code: i64) -> bool {
    if matches!(cmd, "createGroup" | "setGroup") {
        return false;
    }
    !matches!(
        code,
        -101 | -111 | -400 | -404 | -992 | -352 | -412 | -799 | -995
    )
}

/// 构造注入 bili-channel 的双凭据闭包脚本（隐藏 __bfCall 与 replySecret）
pub fn build_init_script(
    raw_bundle: &str,
    call_nonce: &str,
    reply_secret: &str,
) -> Result<String, String> {
    if !raw_bundle.contains(NONCE_PLACEHOLDER) {
        return Err(format!("注入脚本缺少凭据占位符 {NONCE_PLACEHOLDER}"));
    }
    if call_nonce.len() < 16 || call_nonce.contains(NONCE_PLACEHOLDER) {
        return Err("非法 call_nonce".to_string());
    }
    if reply_secret.len() < 16 {
        return Err("非法 reply_secret".to_string());
    }
    let replaced = raw_bundle.replace(NONCE_PLACEHOLDER, call_nonce);
    if replaced.contains(NONCE_PLACEHOLDER) {
        return Err("替换后仍残留未替换凭据占位符".to_string());
    }
    let call_nonce_js = serde_json::to_string(call_nonce).map_err(|e| e.to_string())?;
    let reply_secret_js = serde_json::to_string(reply_secret).map_err(|e| e.to_string())?;

    Ok(format!(
        r#"(() => {{
  if (window.__bfBridgeInstalled) return;
  window.__bfBridgeInstalled = true;
  const CALL_NONCE = {call_nonce_js};
  const REPLY_SECRET = {reply_secret_js};
  const getInvoke = () =>
    window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function'
      ? window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__)
      : null;
  const capturedInvoke = getInvoke();
  {replaced}
  const origCall = typeof window.__bfCall === 'function' ? window.__bfCall : null;
  try {{ delete window.__bfCall; }} catch {{ window.__bfCall = undefined; }}
  Object.defineProperty(window, '__bfDispatch', {{
    value: async function (reqId, cmd, args, nonce) {{
      let payload;
      if (nonce !== CALL_NONCE || !origCall) {{
        payload = {{ ok: false, error: {{ code: -401, message: '调用凭据不匹配' }} }};
      }} else {{
        try {{
          payload = await origCall(cmd, args || {{}}, nonce);
        }} catch (e) {{
          payload = {{ ok: false, error: {{ code: (e && e.code) || -1, message: (e && e.message) || String(e) }} }};
        }}
      }}
      const inv = capturedInvoke || getInvoke();
      if (inv) {{
        try {{
          await inv('bf_channel_reply', {{ reqId, replySecret: REPLY_SECRET, payload }});
        }} catch {{}}
      }}
    }},
    writable: false,
    configurable: false,
    enumerable: false
  }});
}})();"#
    ))
}

fn cmd_timeout(cmd: &str) -> Duration {
    match cmd {
        "ping" | "whoami" => Duration::from_secs(6),
        "diag" => Duration::from_secs(45),
        "upVideos" | "fillUp" => Duration::from_secs(35),
        "createGroup" | "setGroup" => Duration::from_secs(20),
        _ => Duration::from_secs(25),
    }
}

fn error_envelope(code: i64, message: impl Into<String>) -> Value {
    json!({
        "ok": false,
        "error": { "code": code, "message": message.into() }
    })
}

fn destroy_channel_window(app: &AppHandle, state: &ChannelState) {
    if let Some(win) = app.get_webview_window(CHANNEL_LABEL) {
        let _ = win.destroy();
    }
    if let Ok(mut guard) = state.inner.lock() {
        for (_, tx) in guard.pending.drain() {
            let _ = tx.send(error_envelope(-992, "通道已重置或关闭"));
        }
        guard.call_nonce.clear();
        guard.reply_secret.clear();
    }
}

async fn dispatch_once(
    win: &WebviewWindow,
    state: &ChannelState,
    cmd: &str,
    args: Value,
    timeout: Duration,
) -> Value {
    let req_id = Uuid::new_v4().simple().to_string();
    let (tx, rx) = oneshot::channel::<Value>();
    let call_nonce = {
        let mut guard = match state.inner.lock() {
            Ok(g) => g,
            Err(_) => return error_envelope(-992, "通道状态锁异常"),
        };
        if guard.call_nonce.is_empty() {
            return error_envelope(-992, "通道尚未初始化");
        }
        guard.pending.insert(req_id.clone(), tx);
        guard.call_nonce.clone()
    };

    let req_js = serde_json::to_string(&req_id).unwrap_or_else(|_| "\"\"".into());
    let cmd_js = serde_json::to_string(cmd).unwrap_or_else(|_| "\"\"".into());
    let args_js = serde_json::to_string(&args).unwrap_or_else(|_| "{}".into());
    let nonce_js = serde_json::to_string(&call_nonce).unwrap_or_else(|_| "\"\"".into());
    let eval_code = format!(
        "if (typeof window.__bfDispatch === 'function') {{ void window.__bfDispatch({req_js}, {cmd_js}, {args_js}, {nonce_js}); }}"
    );

    if let Err(e) = win.eval(&eval_code) {
        if let Ok(mut guard) = state.inner.lock() {
            guard.pending.remove(&req_id);
        }
        return error_envelope(-992, format!("投递通道指令失败: {e}"));
    }

    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(val)) => val,
        Ok(Err(_)) => error_envelope(-992, "通道连接已中断"),
        Err(_) => {
            if let Ok(mut guard) = state.inner.lock() {
                guard.pending.remove(&req_id);
            }
            error_envelope(-995, format!("指令 {cmd} 执行超时"))
        }
    }
}

async fn ensure_channel_ready(
    app: &AppHandle,
    state: &ChannelState,
    target_url: &str,
) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(CHANNEL_LABEL) {
        let has_nonce = state
            .inner
            .lock()
            .map(|g| !g.call_nonce.is_empty())
            .unwrap_or(false);
        if has_nonce {
            return Ok(existing);
        }
        destroy_channel_window(app, state);
    }

    let parsed = Url::parse(target_url).map_err(|e| format!("无效目标地址: {e}"))?;
    if !is_allowed_bili_url(&parsed) {
        return Err("目标地址不在 B 站 HTTPS 白名单内".to_string());
    }

    let call_nonce = Uuid::new_v4().simple().to_string();
    let reply_secret = Uuid::new_v4().simple().to_string();
    let init_script = build_init_script(RAW_INPAGE_BUNDLE, &call_nonce, &reply_secret)?;

    {
        let mut guard = state.inner.lock().map_err(|_| "通道状态锁异常".to_string())?;
        guard.call_nonce = call_nonce;
        guard.reply_secret = reply_secret;
        guard.pending.clear();
    }

    let win = WebviewWindowBuilder::new(app, CHANNEL_LABEL, WebviewUrl::External(parsed))
        .title("B站隐藏数据通道")
        .visible(false)
        .skip_taskbar(true)
        .inner_size(1024.0, 720.0)
        .initialization_script(&init_script)
        .on_navigation(|nav_url| is_allowed_bili_url(nav_url))
        .build()
        .map_err(|e| format!("创建隐藏通道窗口失败: {e}"))?;

    // 等待页面脚本初始化完成（最长 ~8s，通过只读 ping 探测）
    for _ in 0..20 {
        let probe = dispatch_once(&win, state, "ping", json!({}), Duration::from_millis(500)).await;
        if probe.get("ok").and_then(|v| v.as_bool()) == Some(true) {
            return Ok(win);
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    Ok(win)
}

fn read_dede_user_id(win: &WebviewWindow) -> Option<u64> {
    let url = Url::parse("https://www.bilibili.com/").ok()?;
    let cookies = win.cookies_for_url(url).ok()?;
    for c in cookies {
        if c.name() == "DedeUserID" {
            if let Ok(mid) = c.value().trim().parse::<u64>() {
                if mid > 0 {
                    return Some(mid);
                }
            }
        }
    }
    None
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
    let win = ensure_channel_ready(&app, &state, "https://www.bilibili.com/").await?;
    // 严格遵守 can_replay_command：createGroup / setGroup 及不可重试码一律单次执行，绝不重放
    let resp = dispatch_once(&win, &state, &cmd, arg_val.clone(), cmd_timeout(&cmd)).await;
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
    destroy_channel_window(&app, &state);
    let win2 = ensure_channel_ready(&app, &state, "https://www.bilibili.com/").await?;
    Ok(dispatch_once(&win2, &state, &cmd, arg_val, cmd_timeout(&cmd)).await)
}

#[tauri::command]
pub fn bf_channel_reply(
    webview: Webview,
    state: State<'_, ChannelState>,
    req_id: String,
    reply_secret: String,
    payload: Value,
) -> Result<(), String> {
    if webview.label() != CHANNEL_LABEL {
        return Err("非法回包窗口来源".to_string());
    }
    let sender = {
        let mut guard = state.inner.lock().map_err(|_| "通道状态锁异常".to_string())?;
        if guard.reply_secret.is_empty() || guard.reply_secret != reply_secret {
            return Err("回包凭据不匹配".to_string());
        }
        guard.pending.remove(&req_id)
    };
    if let Some(tx) = sender {
        let _ = tx.send(payload);
    }
    Ok(())
}

#[tauri::command]
pub async fn channel_reset(
    webview: Webview,
    app: AppHandle,
    state: State<'_, ChannelState>,
) -> Result<(), String> {
    ensure_main_window(&webview)?;
    destroy_channel_window(&app, &state);
    let _ = ensure_channel_ready(&app, &state, "https://www.bilibili.com/").await?;
    Ok(())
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
    destroy_channel_window(&app, &state);
    let _ = ensure_channel_ready(&app, &state, &target).await?;
    Ok(())
}

#[tauri::command]
pub fn channel_close(
    webview: Webview,
    app: AppHandle,
    state: State<'_, ChannelState>,
) -> Result<(), String> {
    ensure_main_window(&webview)?;
    destroy_channel_window(&app, &state);
    Ok(())
}

#[tauri::command]
pub async fn open_bili_login(
    webview: Webview,
    app: AppHandle,
    state: State<'_, ChannelState>,
) -> Result<LoginResult, String> {
    ensure_main_window(&webview)?;
    if let Some(existing) = app.get_webview_window(LOGIN_LABEL) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(LoginResult {
            logged_in: false,
            mid: None,
        });
    }

    let login_url =
        Url::parse("https://passport.bilibili.com/login").map_err(|e| e.to_string())?;
    let win = WebviewWindowBuilder::new(&app, LOGIN_LABEL, WebviewUrl::External(login_url))
        .title("登录 B 站账号（登录成功后自动关闭）")
        .inner_size(1020.0, 740.0)
        .center()
        .on_navigation(|nav_url| is_allowed_bili_url(nav_url))
        .build()
        .map_err(|e| format!("打开登录窗口失败: {e}"))?;

    let initial_mid = read_dede_user_id(&win).unwrap_or(0);
    let mut final_mid = initial_mid;
    let mut logged_in = false;

    // 轮询登录 Cookie，最长 5 分钟；窗口被用户关闭即退出
    for _ in 0..600 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let Some(cur_win) = app.get_webview_window(LOGIN_LABEL) else {
            break;
        };
        if let Some(mid) = read_dede_user_id(&cur_win) {
            final_mid = mid;
            if initial_mid == 0 || mid != initial_mid {
                logged_in = true;
                let _ = cur_win.close();
                break;
            }
        }
    }

    if logged_in || final_mid > 0 {
        destroy_channel_window(&app, &state);
    }

    Ok(LoginResult {
        logged_in: logged_in || final_mid > 0,
        mid: if final_mid > 0 { Some(final_mid) } else { None },
    })
}

pub fn close_aux_windows(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LOGIN_LABEL) {
        let _ = w.destroy();
    }
    if let Some(w) = app.get_webview_window(CHANNEL_LABEL) {
        let _ = w.destroy();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_whitelist_allows_only_https_bilibili() {
        assert!(is_allowed_bili_url(&Url::parse("https://www.bilibili.com/").unwrap()));
        assert!(is_allowed_bili_url(&Url::parse("https://space.bilibili.com/123").unwrap()));
        assert!(is_allowed_bili_url(&Url::parse("https://passport.bilibili.com/login").unwrap()));
        assert!(is_allowed_bili_url(&Url::parse("https://bilibili.com/").unwrap()));

        assert!(!is_allowed_bili_url(&Url::parse("http://www.bilibili.com/").unwrap()));
        assert!(!is_allowed_bili_url(&Url::parse("https://evil-bilibili.com/").unwrap()));
        assert!(!is_allowed_bili_url(&Url::parse("https://bilibili.com.evil.com/").unwrap()));
        assert!(!is_allowed_bili_url(&Url::parse("file:///C:/Windows/win.ini").unwrap()));
    }

    #[test]
    fn write_commands_never_replay() {
        for code in [-1, -400, -412, -992, -995, 0, 500] {
            assert!(!can_replay_command("createGroup", code));
            assert!(!can_replay_command("setGroup", code));
        }
        assert!(can_replay_command("upVideos", -1));
        assert!(!can_replay_command("upVideos", -412));
        assert!(!can_replay_command("upVideos", -995));
    }

    #[test]
    fn init_script_replaces_nonce_and_hides_bf_call() {
        let script = build_init_script(
            RAW_INPAGE_BUNDLE,
            "0123456789abcdef0123456789abcdef",
            "fedcba9876543210fedcba9876543210",
        )
        .expect("build init script");
        assert!(!script.contains("__BF_NONCE__"));
        assert!(script.contains("delete window.__bfCall"));
        assert!(script.contains("__bfDispatch"));
        assert!(script.contains("bf_channel_reply"));
    }
}

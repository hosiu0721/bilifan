use crate::channel_policy::{
    build_init_script, can_replay_command, evaluate_login_transition, is_allowed_channel_url,
    is_allowed_login_url, RAW_INPAGE_BUNDLE,
};
use crate::db::ensure_main_window;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::webview::PageLoadEvent;
use tauri::{
    AppHandle, Manager, State, Webview, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tokio::sync::oneshot;
use url::Url;
use uuid::Uuid;

const CHANNEL_LABEL: &str = "bili-channel";
const LOGIN_LABEL: &str = "bili-login";

pub struct ChannelState {
    /// 串行化窗口创建、ping 探测、重置、切换与关闭，防并发覆写密钥或暴露未就绪窗口（M3-3）
    lifecycle_lock: tokio::sync::Mutex<()>,
    inner: Mutex<ChannelInner>,
}

struct ChannelInner {
    ready: bool,
    call_nonce: String,
    reply_secret: String,
    pending: HashMap<String, oneshot::Sender<Value>>,
}

impl Default for ChannelState {
    fn default() -> Self {
        Self {
            lifecycle_lock: tokio::sync::Mutex::new(()),
            inner: Mutex::new(ChannelInner {
                ready: false,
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

fn cmd_timeout(cmd: &str) -> Duration {
    match cmd {
        "ping" | "whoami" => Duration::from_secs(6),
        "diag" => Duration::from_secs(45),
        "upVideos" | "fillUp" => Duration::from_secs(35),
        "createGroup" | "setGroup" | "followUser" => Duration::from_secs(20),
        _ => Duration::from_secs(25),
    }
}

fn error_envelope(code: i64, message: impl Into<String>) -> Value {
    json!({
        "ok": false,
        "error": { "code": code, "message": message.into() }
    })
}

fn destroy_channel_window_locked(app: &AppHandle, state: &ChannelState) {
    if let Some(win) = app.get_webview_window(CHANNEL_LABEL) {
        let _ = win.destroy();
    }
    if let Ok(mut guard) = state.inner.lock() {
        for (_, tx) in guard.pending.drain() {
            let _ = tx.send(error_envelope(-992, "通道已重置或关闭"));
        }
        guard.ready = false;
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

/// 必须在持有 state.lifecycle_lock 时调用（M3-3）
async fn ensure_channel_ready_locked(
    app: &AppHandle,
    state: &ChannelState,
    target_url: &str,
) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(CHANNEL_LABEL) {
        let is_ready = state
            .inner
            .lock()
            .map(|g| g.ready && !g.call_nonce.is_empty())
            .unwrap_or(false);
        if is_ready {
            return Ok(existing);
        }
        destroy_channel_window_locked(app, state);
    }

    let parsed = Url::parse(target_url).map_err(|e| format!("无效目标地址: {e}"))?;
    if !is_allowed_channel_url(&parsed) {
        return Err("目标地址不在隐藏通道 HTTPS 白名单内".to_string());
    }

    let call_nonce = Uuid::new_v4().simple().to_string();
    let reply_secret = Uuid::new_v4().simple().to_string();
    let init_script = build_init_script(RAW_INPAGE_BUNDLE, &call_nonce, &reply_secret)?;

    {
        let mut guard = state.inner.lock().map_err(|_| "通道状态锁异常".to_string())?;
        guard.ready = false;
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
        .on_navigation(|nav_url| is_allowed_channel_url(nav_url))
        .build()
        .map_err(|e| {
            destroy_channel_window_locked(app, state);
            format!("创建隐藏通道窗口失败: {e}")
        })?;

    // 轮询只读 ping 探测，最多 20 次；全失败必须销毁半成品窗口并报错，绝不返回未就绪窗口
    for _ in 0..20 {
        let probe = dispatch_once(&win, state, "ping", json!({}), Duration::from_millis(500)).await;
        if probe.get("ok").and_then(|v| v.as_bool()) == Some(true) {
            if let Ok(mut guard) = state.inner.lock() {
                guard.ready = true;
            }
            return Ok(win);
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    destroy_channel_window_locked(app, state);
    Err("隐藏数据通道初始化超时".to_string())
}

async fn ensure_channel_ready(
    app: &AppHandle,
    state: &ChannelState,
    target_url: &str,
) -> Result<WebviewWindow, String> {
    let _life = state.lifecycle_lock.lock().await;
    ensure_channel_ready_locked(app, state, target_url).await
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

    // 单一重试源（M3-7）：createGroup / setGroup 及不可重试码一律单次执行，绝不重放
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

    let win2 = {
        let _life = state.lifecycle_lock.lock().await;
        destroy_channel_window_locked(&app, &state);
        ensure_channel_ready_locked(&app, &state, "https://www.bilibili.com/").await?
    };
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
    let _life = state.lifecycle_lock.lock().await;
    destroy_channel_window_locked(&app, &state);
    let _ = ensure_channel_ready_locked(&app, &state, "https://www.bilibili.com/").await?;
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
    let _life = state.lifecycle_lock.lock().await;
    destroy_channel_window_locked(&app, &state);
    let _ = ensure_channel_ready_locked(&app, &state, &target).await?;
    Ok(())
}

#[tauri::command]
pub async fn channel_close(
    webview: Webview,
    app: AppHandle,
    state: State<'_, ChannelState>,
) -> Result<(), String> {
    ensure_main_window(&webview)?;
    let _life = state.lifecycle_lock.lock().await;
    destroy_channel_window_locked(&app, &state);
    Ok(())
}

fn clear_bilibili_cookies(win: &WebviewWindow) {
    let is_bili_domain = |domain: &str| {
        let d = domain.trim_start_matches('.').to_ascii_lowercase();
        d == "bilibili.com"
            || d.ends_with(".bilibili.com")
            || d == "biligame.com"
            || d.ends_with(".biligame.com")
    };

    if let Ok(all_cookies) = win.cookies() {
        for c in all_cookies {
            if c.domain().map(is_bili_domain).unwrap_or(false) {
                let _ = win.delete_cookie(c);
            }
        }
    }

    for raw in [
        "https://www.bilibili.com/",
        "https://passport.bilibili.com/",
        "https://space.bilibili.com/",
        "https://api.bilibili.com/",
    ] {
        if let Ok(u) = Url::parse(raw) {
            if let Ok(cookies) = win.cookies_for_url(u) {
                for c in cookies {
                    let _ = win.delete_cookie(c);
                }
            }
        }
    }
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

    if let Some(existing) = app.get_webview_window(LOGIN_LABEL) {
        if !clear {
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
            return Ok(LoginResult {
                logged_in: false,
                mid: None,
            });
        }
        let _ = existing.destroy();
        tokio::time::sleep(Duration::from_millis(80)).await;
    }

    if clear {
        let _life = state.lifecycle_lock.lock().await;
        destroy_channel_window_locked(&app, &state);
    }

    // M3-5 / M8 #6：clear_session 时强制基准为 0，否则优先从已有通道读取基准 mid
    let pre_mid = if clear {
        0
    } else {
        app.get_webview_window(CHANNEL_LABEL)
            .and_then(|ch| read_dede_user_id(&ch))
            .unwrap_or(0)
    };

    let page_loaded = Arc::new(AtomicBool::new(false));
    let loaded_flag = page_loaded.clone();
    let login_closed = Arc::new(AtomicBool::new(false));

    let login_url =
        Url::parse("https://passport.bilibili.com/login").map_err(|e| e.to_string())?;
    let boot_url = if clear {
        Url::parse("https://passport.bilibili.com/robots.txt").map_err(|e| e.to_string())?
    } else {
        login_url.clone()
    };

    let win = WebviewWindowBuilder::new(&app, LOGIN_LABEL, WebviewUrl::External(boot_url))
        .title("登录 B 站账号（登录成功后自动关闭）")
        .inner_size(1020.0, 740.0)
        .center()
        .on_navigation(|nav_url| is_allowed_login_url(nav_url))
        .on_page_load(move |_w, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                loaded_flag.store(true, Ordering::SeqCst);
            }
        })
        .build()
        .map_err(|e| format!("打开登录窗口失败: {e}"))?;

    // M8 #7：监听登录窗关闭/销毁事件，第一时间置位停止轮询，严禁向销毁中的 WebView2 查询 Cookie
    let closed_for_evt = login_closed.clone();
    win.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
        ) {
            closed_for_evt.store(true, Ordering::SeqCst);
        }
    });

    if clear && !login_closed.load(Ordering::SeqCst) {
        // 等待极简同源引导页完成初始化后擦除 B 站域 Cookie 与 passport 会话缓存，再正式打开登录页（不触碰主窗口 localStorage）
        for _ in 0..10 {
            if login_closed.load(Ordering::SeqCst) || page_loaded.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if !login_closed.load(Ordering::SeqCst) {
            clear_bilibili_cookies(&win);
            let _ = win.eval("try { localStorage.clear(); sessionStorage.clear(); } catch {}");
            page_loaded.store(false, Ordering::SeqCst);
            let _ = win.navigate(login_url);
        }
    }

    // 等待登录页首次加载稳定（上限 3s）再采样基准 initial_mid
    for _ in 0..15 {
        if login_closed.load(Ordering::SeqCst)
            || page_loaded.load(Ordering::SeqCst)
            || app.get_webview_window(LOGIN_LABEL).is_none()
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    if login_closed.load(Ordering::SeqCst) {
        return Ok(LoginResult {
            logged_in: false,
            mid: None,
        });
    }

    let initial_mid = if clear {
        0
    } else if pre_mid > 0 {
        pre_mid
    } else if !login_closed.load(Ordering::SeqCst) {
        app.get_webview_window(LOGIN_LABEL)
            .and_then(|w| {
                if login_closed.load(Ordering::SeqCst) {
                    None
                } else {
                    read_dede_user_id(&w)
                }
            })
            .unwrap_or(0)
    } else {
        0
    };

    let mut current_mid = initial_mid;
    let mut saw_logout = false;
    let mut logged_in = false;

    // 轮询登录态变化，最长 5 分钟；窗口被用户关闭即结束
    for _ in 0..600 {
        if login_closed.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        if login_closed.load(Ordering::SeqCst) {
            break;
        }
        let Some(cur_win) = app.get_webview_window(LOGIN_LABEL) else {
            break;
        };
        if login_closed.load(Ordering::SeqCst) {
            break;
        }
        current_mid = read_dede_user_id(&cur_win).unwrap_or(0);
        if initial_mid > 0 && current_mid == 0 {
            saw_logout = true;
        }
        if evaluate_login_transition(initial_mid, current_mid, saw_logout) {
            logged_in = true;
            login_closed.store(true, Ordering::SeqCst);
            let _ = cur_win.close();
            break;
        }
    }

    if logged_in {
        let _life = state.lifecycle_lock.lock().await;
        destroy_channel_window_locked(&app, &state);
        return Ok(LoginResult {
            logged_in: true,
            mid: Some(current_mid),
        });
    }

    // 若用户在窗口内登出了原账号后关窗，则重置通道但返回未登录；直接取消关窗则不破坏原通道
    if saw_logout && current_mid == 0 {
        let _life = state.lifecycle_lock.lock().await;
        destroy_channel_window_locked(&app, &state);
    }

    Ok(LoginResult {
        logged_in: false,
        mid: None,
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

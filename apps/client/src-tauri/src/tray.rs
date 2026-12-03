use crate::channel::close_aux_windows;
use crate::db::{ensure_main_window, DbState};
use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult, MessageLevel};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, Webview, WebviewWindow, WindowEvent};

const TRAY_ICON_BYTES: &[u8] = include_bytes!("../icons/32x32.png");

#[derive(Default)]
struct BusySnapshot {
    busy: bool,
    label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseRequestPayload {
    pub busy: bool,
    pub busy_label: String,
    pub has_tray: bool,
    pub close_pref: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseRouteDecision {
    HideToTray,
    QuitImmediately,
    EmitToFrontend,
}

pub fn normalize_close_pref(raw: &str) -> &'static str {
    match raw.trim() {
        "minimize" => "minimize",
        "quit" => "quit",
        _ => "ask",
    }
}

pub fn decide_close_route(pref: &str, busy: bool, has_tray: bool) -> CloseRouteDecision {
    let norm = normalize_close_pref(pref);
    if has_tray && norm == "minimize" {
        return CloseRouteDecision::HideToTray;
    }
    if !busy && norm == "quit" {
        return CloseRouteDecision::QuitImmediately;
    }
    CloseRouteDecision::EmitToFrontend
}

pub struct TrayRuntime {
    busy: Mutex<BusySnapshot>,
    close_pref: Mutex<String>,
    quitting: AtomicBool,
    tray_available: AtomicBool,
    dialog_open: Arc<AtomicBool>,
}

impl Default for TrayRuntime {
    fn default() -> Self {
        Self {
            busy: Mutex::new(BusySnapshot::default()),
            close_pref: Mutex::new("ask".to_string()),
            quitting: AtomicBool::new(false),
            tray_available: AtomicBool::new(false),
            dialog_open: Arc::new(AtomicBool::new(false)),
        }
    }
}

struct DialogGuard(Arc<AtomicBool>);

impl Drop for DialogGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl TrayRuntime {
    pub fn snapshot(&self) -> (bool, String) {
        self.busy
            .lock()
            .map(|g| (g.busy, g.label.clone()))
            .unwrap_or((false, String::new()))
    }

    pub fn get_close_pref(&self) -> String {
        self.close_pref
            .lock()
            .map(|g| normalize_close_pref(&g).to_string())
            .unwrap_or_else(|_| "ask".to_string())
    }

    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    pub fn is_tray_available(&self) -> bool {
        self.tray_available.load(Ordering::SeqCst)
    }

    /// 尝试获取托盘菜单弹窗防重入锁（M3-6）
    fn try_acquire_dialog(&self) -> Option<DialogGuard> {
        self.dialog_open
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| DialogGuard(self.dialog_open.clone()))
    }
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn quit_app(app: &AppHandle) {
    let rt = app.state::<TrayRuntime>();
    if rt.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
    close_aux_windows(app);
    if let Some(db) = app.try_state::<DbState>() {
        db.checkpoint();
    }
    app.exit(0);
}

fn confirm_quit_from_tray(app: AppHandle) {
    let rt = app.state::<TrayRuntime>();
    let (busy, label) = rt.snapshot();
    if !busy {
        quit_app(&app);
        return;
    }
    let Some(guard) = rt.try_acquire_dialog() else {
        return;
    };
    // M3-6：使用 AsyncMessageDialog 避免在 macOS 子线程调用同步 NSAlert 崩溃
    tauri::async_runtime::spawn(async move {
        let _dialog_guard = guard;
        let desc = if label.is_empty() {
            "当前有后台任务正在运行，确定要中断并彻底退出吗？".to_string()
        } else {
            format!("当前「{label}」，确定要中断并彻底退出吗？")
        };
        let res = AsyncMessageDialog::new()
            .set_level(MessageLevel::Warning)
            .set_title("B站关注整理器")
            .set_description(&desc)
            .set_buttons(MessageButtons::OkCancelCustom(
                "彻底退出".into(),
                "继续运行".into(),
            ))
            .show()
            .await;
        let should_quit = matches!(res, MessageDialogResult::Ok)
            || matches!(res, MessageDialogResult::Custom(ref s) if s == "彻底退出");
        if should_quit {
            quit_app(&app);
        }
    });
}

pub fn setup_tray(app: &AppHandle) {
    let rt = app.state::<TrayRuntime>();
    let icon = match Image::from_bytes(TRAY_ICON_BYTES) {
        Ok(img) => img,
        Err(e) => {
            eprintln!("[tray] 加载内嵌托盘图标失败，降级无托盘模式: {e}");
            rt.tray_available.store(false, Ordering::SeqCst);
            return;
        }
    };

    let Ok(show_item) = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>) else {
        rt.tray_available.store(false, Ordering::SeqCst);
        return;
    };
    let Ok(quit_item) = MenuItem::with_id(app, "quit", "退出程序", true, None::<&str>) else {
        rt.tray_available.store(false, Ordering::SeqCst);
        return;
    };
    let Ok(menu) = Menu::with_items(app, &[&show_item, &quit_item]) else {
        rt.tray_available.store(false, Ordering::SeqCst);
        return;
    };

    let built = TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .tooltip("B站关注整理器")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "quit" => confirm_quit_from_tray(app.clone()),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app);

    match built {
        Ok(_) => rt.tray_available.store(true, Ordering::SeqCst),
        Err(e) => {
            eprintln!("[tray] 创建系统托盘失败，降级无托盘模式防幽灵进程: {e}");
            rt.tray_available.store(false, Ordering::SeqCst);
        }
    }
}

pub fn handle_main_window_event(win: &WebviewWindow, event: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = event else {
        return;
    };
    let app = win.app_handle().clone();
    let rt = app.state::<TrayRuntime>();
    if rt.is_quitting() {
        return;
    }

    api.prevent_close();
    let (busy, busy_label) = rt.snapshot();
    let has_tray = rt.is_tray_available();
    let close_pref = rt.get_close_pref();

    match decide_close_route(&close_pref, busy, has_tray) {
        CloseRouteDecision::HideToTray => {
            let _ = win.hide();
        }
        CloseRouteDecision::QuitImmediately => {
            quit_app(&app);
        }
        CloseRouteDecision::EmitToFrontend => {
            show_main_window(&app);
            let payload = CloseRequestPayload {
                busy,
                busy_label,
                has_tray,
                close_pref,
            };
            if win.emit("bf://close-requested", payload).is_err() {
                quit_app(&app);
            }
        }
    }
}

#[tauri::command]
pub fn set_busy_state(
    webview: Webview,
    rt: State<'_, TrayRuntime>,
    busy: bool,
    label: Option<String>,
) -> Result<(), String> {
    ensure_main_window(&webview)?;
    if let Ok(mut guard) = rt.busy.lock() {
        guard.busy = busy;
        guard.label = if busy {
            label.unwrap_or_default()
        } else {
            String::new()
        };
    }
    Ok(())
}

#[tauri::command]
pub fn set_close_preference(
    webview: Webview,
    rt: State<'_, TrayRuntime>,
    pref: String,
) -> Result<(), String> {
    ensure_main_window(&webview)?;
    let norm = normalize_close_pref(&pref);
    if let Ok(mut guard) = rt.close_pref.lock() {
        *guard = norm.to_string();
    }
    Ok(())
}

#[tauri::command]
pub fn perform_close_action(
    webview: Webview,
    app: AppHandle,
    rt: State<'_, TrayRuntime>,
    action: String,
) -> Result<(), String> {
    ensure_main_window(&webview)?;
    match action.trim() {
        "minimize" => {
            if !rt.is_tray_available() {
                return Err("当前系统托盘不可用，无法最小化到托盘".to_string());
            }
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.hide();
            }
            Ok(())
        }
        "quit" => {
            quit_app(&app);
            Ok(())
        }
        other => Err(format!("不支持的关闭动作: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dialog_reentry_guard_blocks_overlap_and_releases_on_drop() {
        let rt = TrayRuntime::default();
        let g1 = rt.try_acquire_dialog();
        assert!(g1.is_some());
        assert!(rt.try_acquire_dialog().is_none());
        drop(g1);
        assert!(rt.try_acquire_dialog().is_some());
    }

    #[test]
    fn close_preference_normalization_and_routing() {
        assert_eq!(normalize_close_pref("minimize"), "minimize");
        assert_eq!(normalize_close_pref("quit"), "quit");
        assert_eq!(normalize_close_pref("ask"), "ask");
        assert_eq!(normalize_close_pref("invalid_value"), "ask");

        // minimize + 有托盘 → 直接隐藏（无论忙闲）
        assert_eq!(
            decide_close_route("minimize", false, true),
            CloseRouteDecision::HideToTray
        );
        assert_eq!(
            decide_close_route("minimize", true, true),
            CloseRouteDecision::HideToTray
        );
        // minimize + 无托盘 → 必须前端弹窗确认，防幽灵进程
        assert_eq!(
            decide_close_route("minimize", false, false),
            CloseRouteDecision::EmitToFrontend
        );

        // quit + 空闲 → 直接退出；quit + 忙态 → 强制交由前端模态框二次确认
        assert_eq!(
            decide_close_route("quit", false, true),
            CloseRouteDecision::QuitImmediately
        );
        assert_eq!(
            decide_close_route("quit", false, false),
            CloseRouteDecision::QuitImmediately
        );
        assert_eq!(
            decide_close_route("quit", true, true),
            CloseRouteDecision::EmitToFrontend
        );

        // ask → 始终交由前端模态框展示
        assert_eq!(
            decide_close_route("ask", false, true),
            CloseRouteDecision::EmitToFrontend
        );
    }
}

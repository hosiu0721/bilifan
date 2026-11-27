use crate::channel::close_aux_windows;
use crate::db::{ensure_main_window, DbState};
use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult, MessageLevel};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, Webview, WebviewWindow, WindowEvent};

const TRAY_ICON_BYTES: &[u8] = include_bytes!("../icons/32x32.png");

#[derive(Default)]
struct BusySnapshot {
    busy: bool,
    label: String,
}

pub struct TrayRuntime {
    busy: Mutex<BusySnapshot>,
    quitting: AtomicBool,
    tray_available: AtomicBool,
    dialog_open: Arc<AtomicBool>,
}

impl Default for TrayRuntime {
    fn default() -> Self {
        Self {
            busy: Mutex::new(BusySnapshot::default()),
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

    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    pub fn is_tray_available(&self) -> bool {
        self.tray_available.load(Ordering::SeqCst)
    }

    /// 尝试获取弹窗防重入锁（M3-6）：已存在弹窗时返回 None，避免多次连点叠加多个确认框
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
    let Some(guard) = rt.try_acquire_dialog() else {
        return;
    };
    let (busy, label) = rt.snapshot();
    let has_tray = rt.is_tray_available();
    let win_clone = win.clone();

    tauri::async_runtime::spawn(async move {
        let _dialog_guard = guard;
        if has_tray {
            let desc = if busy {
                format!(
                    "当前「{}」，最小化到系统托盘可在后台继续执行且随时恢复。",
                    if label.is_empty() {
                        "有任务运行中"
                    } else {
                        &label
                    }
                )
            } else {
                "最小化到系统托盘后可随时从右下角图标重新打开，或选择彻底退出。".to_string()
            };
            let res = AsyncMessageDialog::new()
                .set_level(if busy {
                    MessageLevel::Warning
                } else {
                    MessageLevel::Info
                })
                .set_title("关闭主窗口")
                .set_description(&desc)
                .set_buttons(MessageButtons::YesNoCancelCustom(
                    "最小化到托盘".into(),
                    "彻底退出".into(),
                    "取消".into(),
                ))
                .show()
                .await;
            match res {
                MessageDialogResult::Yes => {
                    let _ = win_clone.hide();
                }
                MessageDialogResult::No => quit_app(&app),
                MessageDialogResult::Custom(ref s) if s == "最小化到托盘" => {
                    let _ = win_clone.hide();
                }
                MessageDialogResult::Custom(ref s) if s == "彻底退出" => quit_app(&app),
                _ => {}
            }
        } else {
            // 无托盘降级：不提供隐藏选项，防止产生无法唤醒的幽灵进程
            let desc = if busy {
                format!(
                    "系统托盘不可用。当前「{}」，确定要彻底退出吗？",
                    if label.is_empty() {
                        "有任务运行中"
                    } else {
                        &label
                    }
                )
            } else {
                "系统托盘不可用，关闭窗口将彻底退出程序。确定退出吗？".to_string()
            };
            let res = AsyncMessageDialog::new()
                .set_level(MessageLevel::Warning)
                .set_title("退出确认")
                .set_description(&desc)
                .set_buttons(MessageButtons::OkCancelCustom(
                    "彻底退出".into(),
                    "继续使用".into(),
                ))
                .show()
                .await;
            let should_quit = matches!(res, MessageDialogResult::Ok)
                || matches!(res, MessageDialogResult::Custom(ref s) if s == "彻底退出");
            if should_quit {
                quit_app(&app);
            }
        }
    });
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dialog_reentry_guard_blocks_overlap_and_releases_on_drop() {
        let rt = TrayRuntime::default();
        let g1 = rt.try_acquire_dialog();
        assert!(g1.is_some());
        // 弹窗打开期间禁止重入叠窗
        assert!(rt.try_acquire_dialog().is_none());
        drop(g1);
        // 弹窗关闭后自动复位，可再次打开
        assert!(rt.try_acquire_dialog().is_some());
    }
}

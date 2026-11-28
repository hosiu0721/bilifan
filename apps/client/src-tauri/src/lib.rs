#[cfg(not(target_os = "android"))]
mod channel;
#[cfg(target_os = "android")]
#[path = "channel_android.rs"]
mod channel;

mod channel_policy;
mod db;
mod legacy;
mod platform;

#[cfg(not(target_os = "android"))]
mod tray;
#[cfg(target_os = "android")]
mod tray {
    use crate::db::ensure_main_window;
    use tauri::Webview;

    #[derive(Default)]
    pub struct TrayRuntime;

    #[tauri::command]
    pub fn set_busy_state(
        webview: Webview,
        _busy: bool,
        _label: Option<String>,
    ) -> Result<(), String> {
        ensure_main_window(&webview)?;
        Ok(())
    }
}

use channel::ChannelState;
use db::DbState;
use std::path::PathBuf;
use tauri::Manager;
use tray::TrayRuntime;

fn resolve_db_path(app: &tauri::App) -> Result<PathBuf, String> {
    if let Ok(custom) = std::env::var("BF_DATA_DIR") {
        let dir = PathBuf::from(custom.trim());
        if !dir.as_os_str().is_empty() {
            return Ok(dir.join("bilifan.db"));
        }
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("获取应用数据目录失败: {e}"))?;
    Ok(dir.join("bilifan.db"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::show_main_window(app);
        }));
    }

    #[cfg(target_os = "android")]
    {
        builder = builder.plugin(tauri_plugin_bili_mobile::init());
    }

    builder
        .manage(ChannelState::default())
        .manage(TrayRuntime::default())
        .setup(|app| {
            let db_path = resolve_db_path(app)?;
            let db_state = DbState::open(&db_path)?;
            app.manage(db_state);

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                tray::setup_tray(app.handle());
                if let Some(main_win) = app.get_webview_window("main") {
                    let win_for_cb = main_win.clone();
                    main_win.on_window_event(move |event| {
                        tray::handle_main_window_event(&win_for_cb, event);
                    });
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            db::sql_select,
            db::sql_batch,
            channel::channel_call,
            channel::channel_reset,
            channel::channel_switch,
            channel::channel_close,
            channel::bf_channel_reply,
            channel::open_bili_login,
            tray::set_busy_state,
            platform::set_keep_awake,
            platform::open_external_url,
            platform::save_text_file,
            platform::open_json_file,
            legacy::detect_legacy_store,
            legacy::load_legacy_bundle,
        ])
        .run(tauri::generate_context!())
        .expect("启动 B站关注整理器失败");
}

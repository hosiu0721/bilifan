const COMMANDS: &[&str] = &[
    "sql_select",
    "sql_batch",
    "db_get_active_scope",
    "db_switch_scope",
    "db_list_accounts",
    "db_get_account_categories",
    "db_get_account_bundle",
    "db_delete_account",
    "channel_call",
    "channel_reset",
    "channel_switch",
    "channel_close",
    "bf_channel_reply",
    "open_bili_login",
    "set_busy_state",
    "set_close_preference",
    "perform_close_action",
    "set_keep_awake",
    "open_external_url",
    "save_text_file",
    "save_binary_file",
    "save_batch_files",
    "open_json_file",
    "detect_legacy_store",
    "load_legacy_bundle",
];

fn main() {
    println!("cargo:rerun-if-changed=../../../packages/core/dist/inpage-bundle.iife.js");
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}

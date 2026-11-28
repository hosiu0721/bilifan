const COMMANDS: &[&str] = &[
    "sql_select",
    "sql_batch",
    "channel_call",
    "channel_reset",
    "channel_switch",
    "channel_close",
    "bf_channel_reply",
    "open_bili_login",
    "set_busy_state",
    "set_keep_awake",
    "open_external_url",
    "save_text_file",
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

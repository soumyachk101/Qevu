// [INPUT]: Tauri configuration and package metadata.
// [OUTPUT]: Starts the desktop window and serves app_info through IPC.
// [POS]: Native entry point for the Qevu renderer.
// [PROTOCOL]: Update this header on change, then check AGENTS.md

#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

use qevu_core::AppInfo;

#[tauri::command]
fn app_info(app: tauri::AppHandle) -> AppInfo {
    AppInfo::new(
        app.package_info().name.clone(),
        app.package_info().version.to_string(),
    )
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![app_info])
        .run(tauri::generate_context!())
        .expect("failed to start Qevu desktop");
}

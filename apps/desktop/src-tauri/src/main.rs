// [INPUT]: Tauri app data location, SQLite conversation store and package metadata.
// [OUTPUT]: Starts the desktop window and serves app_info through IPC.
// [POS]: Native entry point for the Qevu renderer.
// [PROTOCOL]: Update this header on change, then check AGENTS.md

#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

use qevu_core::AppInfo;
use qevu_storage::Store;
use std::{fs, sync::Mutex};
use tauri::Manager;

#[tauri::command]
fn app_info(app: tauri::AppHandle) -> AppInfo {
    AppInfo::new(
        app.package_info().name.clone(),
        app.package_info().version.to_string(),
    )
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let directory = app.path().app_local_data_dir()?.join("workspace");
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(&directory)?;
            let store = Store::open(&directory.join("conversations.sqlite3"))?;
            app.manage(Mutex::new(store));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![app_info])
        .run(tauri::generate_context!())
        .expect("failed to start Qevu desktop");
}

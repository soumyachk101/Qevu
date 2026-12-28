// [INPUT]: Tauri package resources, verified models and the SQLite conversation store.
// [OUTPUT]: Creates the main window, starts idle model release, and registers chat, preferences, catalog and runtime commands.
// [POS]: Native entry point for the Qevu renderer and managed runtime lifecycle.
// [PROTOCOL]: Update this header on change, then check AGENTS.md

#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

mod branches_backup;
mod chat;
mod chat_run;
mod conversation_search;
mod conversations;
mod media;
mod memory;
mod memory_pressure;
mod models;
mod preferences;
mod projects;
mod runtime;
#[cfg(test)]
mod security_audit;
mod tools;
mod updates;
mod voice;
mod web;

use qevu_core::AppInfo;
use qevu_storage::Store;
use std::fs;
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
            let mut store = Store::open(&directory.join("conversations.sqlite3"))?;
            let manager = qevu_models::ModelManager::open(&app.path().app_local_data_dir()?)?;
            models::restore_selection(&manager, &mut store)?;
            app.manage(conversations::Conversations::new(store, directory)?);
            app.manage(models::Models::new(manager));
            runtime::spawn_idle_reaper(app.handle().clone());
            Ok(())
        })
        .manage(chat_run::Coordinator::default())
        .manage(media::StagedImages::default())
        .manage(projects::Projects::default())
        .manage(runtime::ManagedRuntime::default())
        .manage(tools::ToolsState::default())
        .manage(voice::VoiceSession::default())
        .invoke_handler(tauri::generate_handler![
            app_info,
            updates::app_update_check,
            updates::app_update_install,
            updates::app_restart,
            conversations::chat_new,
            conversations::chat_list,
            conversations::chat_history,
            conversation_search::chat_search,
            branches_backup::branch_list,
            branches_backup::branch_create,
            branches_backup::branch_delete,
            branches_backup::branch_export,
            branches_backup::backup_list,
            branches_backup::backup_export,
            branches_backup::backup_restore,
            chat::chat_send,
            chat::chat_stop,
            media::image_pick_and_prepare,
            media::image_discard,
            memory::memory_enabled,
            memory::memory_set_enabled,
            memory::memory_list,
            memory::memory_add,
            memory::memory_edit,
            memory::memory_delete,
            memory::memory_clear,
            preferences::preferences_get,
            preferences::preferences_set,
            models::model_catalog,
            models::model_installed,
            models::model_retry,
            runtime::model_select,
            runtime::model_active,
            models::model_list,
            models::model_download,
            models::model_import,
            models::model_cancel,
            models::model_remove,
            projects::project_create,
            projects::project_list,
            projects::project_delete,
            projects::project_preview,
            projects::project_import,
            projects::project_sources,
            projects::project_source_open,
            runtime::runtime_start,
            runtime::runtime_stop,
            runtime::runtime_status,
            runtime::vision_capabilities,
            tools::tools_list,
            tools::tools_selected_files,
            tools::tools_select_file,
            tools::tools_revoke_file,
            tools::tools_preview,
            tools::tools_execute,
            voice::voice_capabilities,
            voice::voice_start_recording,
            voice::voice_live_status,
            voice::voice_stop_recording,
            voice::voice_cancel_recording,
            voice::voice_speak_text,
            web::web_fetch_url,
            web::web_search
        ])
        .build(tauri::generate_context!())
        .expect("failed to start Qevu desktop")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                let state = app.state::<runtime::ManagedRuntime>();
                drop(state.blocking_lock().take());
            }
        });
}

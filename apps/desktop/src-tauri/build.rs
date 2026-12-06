// [INPUT]: Tauri build configuration and the application command list.
// [OUTPUT]: Emits desktop resources and permissions for metadata, chat, scoped search and inference.
// [POS]: Connects the host command to the main window's capability.
// [PROTOCOL]: Update this header on change, then check AGENTS.md

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "app_info",
        "chat_new",
        "chat_list",
        "chat_history",
        "chat_search",
        "branch_list",
        "branch_create",
        "branch_delete",
        "branch_export",
        "backup_list",
        "backup_export",
        "backup_restore",
        "chat_send",
        "chat_stop",
        "image_pick_and_prepare",
        "image_discard",
        "memory_enabled",
        "memory_set_enabled",
        "memory_list",
        "memory_add",
        "memory_edit",
        "memory_delete",
        "memory_clear",
        "model_list",
        "model_download",
        "model_import",
        "model_cancel",
        "model_remove",
        "project_create",
        "project_list",
        "project_delete",
        "project_preview",
        "project_import",
        "project_sources",
        "project_source_open",
        "runtime_start",
        "runtime_stop",
        "runtime_status",
        "vision_capabilities",
        "tools_list",
        "tools_selected_files",
        "tools_select_file",
        "tools_revoke_file",
        "tools_preview",
        "tools_execute",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to prepare Qevu desktop resources");
}

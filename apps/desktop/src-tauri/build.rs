// [INPUT]: Tauri build configuration and the application command list.
// [OUTPUT]: Emits desktop resources and permissions for metadata, preferences, catalog, chat, scoped search and inference.
// [POS]: Connects the host command to the main window's capability.
// [PROTOCOL]: Update this header on change, then check AGENTS.md

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "app_info",
        "app_update_check",
        "app_update_install",
        "app_restart",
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
        "preferences_get",
        "preferences_set",
        "model_catalog",
        "model_installed",
        "model_retry",
        "model_select",
        "model_active",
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
        "voice_capabilities",
        "voice_start_recording",
        "voice_live_status",
        "voice_stop_recording",
        "voice_cancel_recording",
        "voice_speak_text",
        "web_fetch_url",
        "web_search",
    ]);
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let out_dir = std::path::PathBuf::from(
            std::env::var("OUT_DIR").expect("OUT_DIR set during build.rs"),
        );
        let obj = out_dir.join("macos_voice.o");
        let lib = out_dir.join("libqevu_macos_voice.a");
        let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
            Ok("x86_64") => "x86_64",
            _ => "arm64",
        };
        let clang_status = std::process::Command::new("clang")
            .args([
                "-fobjc-arc",
                "-Wall",
                "-Wextra",
                "-Werror",
                "-mmacosx-version-min=13.3",
                "-arch",
                arch,
                "-c",
                "src/macos_voice.m",
                "-o",
            ])
            .arg(&obj)
            .status()
            .expect("failed to invoke clang for macos_voice.m");
        assert!(
            clang_status.success(),
            "clang failed compiling macos_voice.m"
        );
        let ar_status = std::process::Command::new("ar")
            .arg("rcs")
            .arg(&lib)
            .arg(&obj)
            .status()
            .expect("failed to archive libqevu_macos_voice.a");
        assert!(
            ar_status.success(),
            "ar failed archiving libqevu_macos_voice.a"
        );
        println!("cargo:rerun-if-changed=src/macos_voice.m");
        println!("cargo:rustc-link-search=native={}", out_dir.display());
        println!("cargo:rustc-link-lib=static=qevu_macos_voice");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=Speech");
    }
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to prepare Qevu desktop resources");
}

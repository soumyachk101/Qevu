// [INPUT]: Tauri build configuration and the application command list.
// [OUTPUT]: Emits desktop resources and the app_info command permissions.
// [POS]: Connects the host command to the main window's capability.
// [PROTOCOL]: Update this header on change, then check AGENTS.md

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&["app_info"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to prepare Qevu desktop resources");
}

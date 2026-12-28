//! [INPUT]: Desktop Tauri config, capabilities, manifests, renderer sources, and synthetic canaries.
//! [OUTPUT]: Regression tests for CSP, narrow capabilities, renderer isolation, and canary redaction.
//! [POS]: Host-side security audit gate compiled only during `cargo test`.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::chat_run::RunError;
use crate::conversation_search::search;
use crate::conversations::Conversations;
use qevu_models::{ApprovedFile, ArtifactId, ModelManager};
use qevu_storage::{Outcome, Store, Uuid, MAX_MESSAGE_BYTES};
use serde_json::Value;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const CANARY_SECRET: &str = "CANARY_SECRET_TOKEN_9911";
const CANARY_PROMPT: &str = "CANARY_USER_PROMPT_8822";
const CANARY_PATH_SECRET: &str = "CANARY_PATH_SECRET_7733";

fn collect_ts_sources(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        if path.is_dir() {
            collect_ts_sources(&path, out);
        } else if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            if (name.ends_with(".ts") || name.ends_with(".tsx"))
                && !name.ends_with(".test.ts")
                && !name.ends_with(".test.tsx")
            {
                out.push(path);
            }
        }
    }
}

#[test]
fn strict_csp_and_window_isolation_in_tauri_conf() {
    let conf: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let security = &conf["app"]["security"];
    let csp = security["csp"].as_str().expect("missing production CSP");
    for required in [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self'",
        "font-src 'self'",
        "connect-src 'self' ipc: http://ipc.localhost",
        "base-uri 'none'",
        "form-action 'none'",
        "object-src 'none'",
        "frame-src 'none'",
    ] {
        assert!(csp.contains(required), "CSP missing directive: {required}");
    }
    for forbidden in [
        "'unsafe-inline'",
        "'unsafe-eval'",
        "*",
        "data:",
        "blob:",
        "https:",
    ] {
        assert!(
            !csp.to_ascii_lowercase().contains(forbidden),
            "CSP must not allow {forbidden}"
        );
    }
    let stripped = csp.replace("http://ipc.localhost", "");
    assert!(
        !stripped.to_ascii_lowercase().contains("http:"),
        "CSP must not allow arbitrary http: origins"
    );
    assert_ne!(conf["app"]["withGlobalTauri"].as_bool(), Some(true));
    assert_ne!(
        security["dangerousDisableAssetCspModification"].as_bool(),
        Some(true)
    );
    assert_eq!(
        security["capabilities"].as_array().unwrap(),
        &[Value::String("main-window".into())]
    );
    let windows = conf["app"]["windows"].as_array().unwrap();
    assert_eq!(windows.len(), 1);
    assert_eq!(windows[0]["label"].as_str(), Some("main"));
    assert_eq!(windows[0]["dragDropEnabled"].as_bool(), Some(false));
}

#[test]
fn narrow_capabilities_match_app_manifest_without_privileged_plugins() {
    let cap: Value = serde_json::from_str(include_str!("../capabilities/main.json")).unwrap();
    assert_eq!(cap["identifier"].as_str(), Some("main-window"));
    assert_eq!(
        cap["windows"].as_array().unwrap(),
        &[Value::String("main".into())]
    );
    let expected = [
        "allow-app-info",
        "allow-app-update-check",
        "allow-app-update-install",
        "allow-app-restart",
        "allow-chat-new",
        "allow-chat-list",
        "allow-chat-history",
        "allow-chat-search",
        "allow-branch-list",
        "allow-branch-create",
        "allow-branch-delete",
        "allow-branch-export",
        "allow-backup-list",
        "allow-backup-export",
        "allow-backup-restore",
        "allow-chat-send",
        "allow-chat-stop",
        "allow-image-pick-and-prepare",
        "allow-image-discard",
        "allow-memory-enabled",
        "allow-memory-set-enabled",
        "allow-memory-list",
        "allow-memory-add",
        "allow-memory-edit",
        "allow-memory-delete",
        "allow-memory-clear",
        "allow-preferences-get",
        "allow-preferences-set",
        "allow-model-catalog",
        "allow-model-installed",
        "allow-model-retry",
        "allow-model-select",
        "allow-model-active",
        "allow-model-list",
        "allow-model-download",
        "allow-model-import",
        "allow-model-cancel",
        "allow-model-remove",
        "allow-project-create",
        "allow-project-list",
        "allow-project-delete",
        "allow-project-preview",
        "allow-project-import",
        "allow-project-sources",
        "allow-project-source-open",
        "allow-runtime-start",
        "allow-runtime-stop",
        "allow-runtime-status",
        "allow-vision-capabilities",
        "allow-tools-list",
        "allow-tools-selected-files",
        "allow-tools-select-file",
        "allow-tools-revoke-file",
        "allow-tools-preview",
        "allow-tools-execute",
        "allow-voice-capabilities",
        "allow-voice-start-recording",
        "allow-voice-live-status",
        "allow-voice-stop-recording",
        "allow-voice-cancel-recording",
        "allow-voice-speak-text",
        "allow-web-fetch-url",
        "allow-web-search",
    ];
    let perms: Vec<&str> = cap["permissions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(perms.first(), Some(&"core:window:allow-start-dragging"));
    assert_eq!(&perms[1..], expected);

    let build_rs = include_str!("../build.rs");
    for perm in expected {
        let cmd = perm.strip_prefix("allow-").unwrap().replace('-', "_");
        assert!(
            build_rs.contains(&format!("\"{cmd}\"")),
            "build.rs missing command {cmd}"
        );
    }

    let cargo_toml = include_str!("../Cargo.toml");
    let package_json = include_str!("../../package.json");
    for plugin in [
        "tauri-plugin-fs",
        "tauri-plugin-shell",
        "tauri-plugin-http",
        "tauri-plugin-opener",
        "tauri-plugin-process",
        "tauri-plugin-os",
        "@tauri-apps/plugin-",
    ] {
        assert!(!cargo_toml.contains(plugin), "forbidden plugin {plugin}");
        assert!(!package_json.contains(plugin), "forbidden plugin {plugin}");
    }
}

#[test]
fn renderer_source_enforces_isolation_without_unsafe_sinks_or_network() {
    let desktop_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let index_html = fs::read_to_string(desktop_root.join("index.html")).unwrap();
    assert!(!index_html.contains("http://"));
    assert!(!index_html.contains("https://"));
    assert!(index_html.contains("<script type=\"module\" src=\"/src/main.tsx\"></script>"));

    let mut files = Vec::new();
    collect_ts_sources(&desktop_root.join("src"), &mut files);
    assert!(!files.is_empty());
    let forbidden = [
        "dangerouslySetInnerHTML",
        ".innerHTML",
        ".outerHTML",
        "document.write(",
        "eval(",
        "new Function(",
        "fetch(",
        "XMLHttpRequest",
        "WebSocket",
        "window.open(",
        "@tauri-apps/plugin-",
    ];
    for file in files {
        let content = fs::read_to_string(&file).unwrap();
        for pattern in forbidden {
            assert!(
                !content.contains(pattern),
                "{} contains forbidden renderer API {pattern}",
                file.display()
            );
        }
    }
}

fn assert_canary_absent(text: &str) {
    for canary in [CANARY_SECRET, CANARY_PROMPT, CANARY_PATH_SECRET] {
        assert!(!text.contains(canary), "canary leaked in output: {canary}");
    }
}

#[test]
fn canary_child_process() {
    if env::var_os("QEVU_CANARY_AUDIT").is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let durable = Store::open(&root.join("history.sqlite")).unwrap();
    let conversations = Conversations::new(durable, root.clone()).unwrap();

    // Exercise temporary and durable error paths with synthetic canaries.
    for temporary in [false, true] {
        let mut store = conversations.selected(temporary).lock().unwrap();
        let id = store.create_conversation(CANARY_PROMPT).unwrap();
        let oversized = format!("{CANARY_PROMPT}{}", "x".repeat(MAX_MESSAGE_BYTES));
        let start_err = store
            .start_run(id, &oversized, CANARY_SECRET)
            .err()
            .unwrap()
            .to_string();
        assert_canary_absent(&start_err);

        let run = store.start_run(id, CANARY_PROMPT, "fixture").unwrap();
        let append_err = store
            .append_partial(run.id, 999, CANARY_SECRET)
            .unwrap_err()
            .to_string();
        assert_canary_absent(&append_err);

        store
            .finish_run(run.id, 0, CANARY_PROMPT, Outcome::Completed, None)
            .unwrap();
        drop(store);

        let search_err = search(&conversations, temporary, &format!("{CANARY_PROMPT}\0"))
            .err()
            .unwrap()
            .to_string();
        assert_canary_absent(&search_err);
    }

    let missing_err = conversations
        .selected(false)
        .lock()
        .unwrap()
        .require_conversation(Uuid::new_v4())
        .unwrap_err()
        .to_string();
    assert_canary_absent(&missing_err);

    let manager = ModelManager::open(&root).unwrap();
    let path_err = ApprovedFile::open(&root.join(CANARY_PATH_SECRET))
        .err()
        .unwrap()
        .to_string();
    assert_canary_absent(&path_err);
    let remove_err = manager.remove(ArtifactId::Text).err();
    if let Some(err) = remove_err {
        assert_canary_absent(&err.to_string());
    }
    assert_canary_absent(&format!("{:?}", RunError::InvalidInput));
}

#[test]
fn synthetic_canary_errors_and_process_output_remain_redacted() {
    let output = Command::new(env::current_exe().unwrap())
        .args([
            "--exact",
            "security_audit::canary_child_process",
            "--nocapture",
        ])
        .env("QEVU_CANARY_AUDIT", "1")
        .env("QEVU_CANARY_ENV_SECRET", CANARY_SECRET)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "canary child failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stdout.contains("1 passed"));
    assert_canary_absent(&stdout);
    assert_canary_absent(&stderr);
}

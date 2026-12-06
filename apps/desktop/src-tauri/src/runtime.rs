//! [INPUT]: App-owned resource and model directories plus a qualified backend selection.
//! [OUTPUT]: Start, stop and inspect the private inference session.
//! [POS]: The native host owns the child; no runtime path, port or credential crosses IPC.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_inference::{Backend, Profile, Resources, Runtime, Status};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path};
use tauri::{AppHandle, Manager, State};
use tokio::sync::Mutex;

pub(crate) struct Session {
    pub runtime: Runtime,
    _lease: qevu_models::ReadLease,
}

pub(crate) type ManagedRuntime = Mutex<Option<Session>>;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Engine {
    Cpu,
    Metal,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum RuntimeState {
    Stopped,
    Ready,
    Generating,
    Failed,
}

#[derive(Deserialize)]
struct Inventory {
    files: Vec<Entry>,
}
#[derive(Deserialize)]
struct Entry {
    path: String,
    sha256: String,
}

fn is_link_or_reparse(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn verify(path: &Path, expected: &str) -> Result<(), &'static str> {
    let meta = fs::symlink_metadata(path).map_err(|_| "resource unavailable")?;
    if !meta.is_file() || is_link_or_reparse(&meta) {
        return Err("resource is not a regular file");
    }
    let mut file = File::open(path).map_err(|_| "resource unavailable")?;
    let mut hash = Sha256::new();
    let mut buf = vec![0; 1024 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|_| "resource read failed")?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    if hex::encode(hash.finalize()) != expected {
        return Err("resource integrity failure");
    }
    Ok(())
}

fn resources(app: AppHandle, model: &Path) -> Result<Resources, &'static str> {
    let dir = app
        .path()
        .resource_dir()
        .map_err(|_| "runtime location unavailable")?
        .join("runtime");
    let inventory: Inventory = serde_json::from_str(include_str!("../gen/runtime/inventory.json"))
        .map_err(|_| "invalid inventory")?;
    for entry in &inventory.files {
        let rel = Path::new(&entry.path);
        if entry.path.is_empty()
            || rel.is_absolute()
            || rel.components().any(|c| !matches!(c, Component::Normal(_)))
        {
            return Err("invalid inventory");
        }
        verify(&dir.join(rel), &entry.sha256)?;
    }
    for item in fs::read_dir(&dir).map_err(|_| "runtime location unavailable")? {
        let name = item.map_err(|_| "runtime entry unavailable")?.file_name();
        if name != "inventory.json"
            && name != "notices"
            && !inventory
                .files
                .iter()
                .any(|f| Some(f.path.as_str()) == name.to_str())
        {
            return Err("unexpected runtime resource");
        }
    }
    Resources::new(&dir, model).map_err(|_| "runtime resources unavailable")
}

#[tauri::command]
pub(crate) async fn runtime_start(
    app: AppHandle,
    engine: Engine,
    models: State<'_, crate::models::Models>,
    state: State<'_, ManagedRuntime>,
) -> Result<(), String> {
    let mut current = state.try_lock().map_err(|_| "runtime busy")?;
    if let Some(session) = current.as_mut() {
        let runtime = &mut session.runtime;
        if !matches!(runtime.status(), Status::Failed(_) | Status::Stopped) {
            return Err("runtime busy".into());
        }
        runtime.stop().map_err(|error| error.to_string())?;
    }
    *current = Some(load(app, models.manager.clone(), Some(engine)).await?);
    Ok(())
}

pub(crate) async fn load(
    app: AppHandle,
    manager: std::sync::Arc<qevu_models::ModelManager>,
    engine: Option<Engine>,
) -> Result<Session, String> {
    let (files, lease) = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        crate::memory_pressure::before_model_load()?;
        let lease = manager
            .lease(qevu_models::ArtifactId::Text)
            .map_err(|e| e.to_string())?;
        Ok((resources(app, lease.path())?, lease))
    })
    .await
    .map_err(|_| "resource worker failed")??;
    let mut runtime = Runtime::new(files);
    let automatic = engine.is_none();
    let backend = match engine {
        Some(Engine::Metal) => Backend::Metal,
        None if cfg!(all(target_os = "macos", target_arch = "aarch64")) => Backend::Metal,
        _ => Backend::Cpu,
    };
    if let Err(err) = runtime.start(Profile::Text4096(backend)).await {
        if !automatic || backend == Backend::Cpu {
            return Err(err.to_string());
        }
        runtime
            .restart(Profile::Text4096(Backend::Cpu))
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(Session {
        runtime,
        _lease: lease,
    })
}

#[tauri::command]
pub(crate) async fn runtime_stop(state: State<'_, ManagedRuntime>) -> Result<(), String> {
    let mut current = state.lock().await;
    if let Some(session) = current.as_mut() {
        let runtime = &mut session.runtime;
        runtime.stop().map_err(|error| error.to_string())?;
    }
    *current = None;
    Ok(())
}

#[tauri::command]
pub(crate) async fn runtime_status(
    state: State<'_, ManagedRuntime>,
) -> Result<RuntimeState, String> {
    let mut current = state.try_lock().map_err(|_| "runtime busy")?;
    Ok(match current.as_mut().map(|s| s.runtime.status()) {
        None | Some(Status::Stopped) => RuntimeState::Stopped,
        Some(Status::Ready(_)) => RuntimeState::Ready,
        Some(Status::Generating(_, _)) => RuntimeState::Generating,
        Some(Status::Failed(_)) => RuntimeState::Failed,
    })
}

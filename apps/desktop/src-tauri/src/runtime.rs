//! [INPUT]: App-owned resource and model directories plus a qualified backend selection.
//! [OUTPUT]: Start, stop, inspect and idle-release the private inference session.
//! [POS]: The native host owns the child and its model lease; no runtime path, port or credential crosses IPC.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_inference::{Backend, Profile, Resources, Runtime, Status};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use tokio::sync::Mutex;

pub(crate) const DEFAULT_IDLE_UNLOAD: Duration = Duration::from_secs(10 * 60);
const IDLE_REAPER_POLL: Duration = Duration::from_secs(60);
static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);

pub(crate) struct Session {
    pub runtime: Runtime,
    _lease: qevu_models::ReadLease,
    _projector: Option<qevu_models::ReadLease>,
    id: u64,
    last_activity: Instant,
    generation_active: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VisionCapabilities {
    projector_installed: bool,
    runtime_vision_ready: bool,
    reason: Option<String>,
}

pub(crate) type ManagedRuntime = Mutex<Option<Session>>;

impl Session {
    fn new(
        runtime: Runtime,
        lease: qevu_models::ReadLease,
        projector: Option<qevu_models::ReadLease>,
    ) -> Self {
        Self {
            runtime,
            _lease: lease,
            _projector: projector,
            id: NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed),
            last_activity: Instant::now(),
            generation_active: false,
        }
    }

    pub(crate) fn id(&self) -> u64 {
        self.id
    }

    pub(crate) fn has_loaded_projector(&self) -> bool {
        self._projector.is_some()
    }

    pub(crate) fn begin_inference(&mut self) -> Result<(), &'static str> {
        if self.generation_active || matches!(self.runtime.status(), Status::Generating(_, _)) {
            return Err("runtime busy");
        }
        self.generation_active = true;
        self.touch();
        Ok(())
    }

    pub(crate) fn finish_inference(&mut self) {
        self.generation_active = false;
        self.touch();
    }

    pub(crate) fn touch(&mut self) {
        self.last_activity = Instant::now();
    }
}

fn idle_expired(last_activity: Instant, now: Instant, generation_active: bool) -> bool {
    !generation_active && now.saturating_duration_since(last_activity) >= DEFAULT_IDLE_UNLOAD
}

pub(crate) async fn finish_generation(app: &AppHandle, session_id: u64) {
    let state = app.state::<ManagedRuntime>();
    let mut current = state.lock().await;
    if let Some(session) = current.as_mut().filter(|session| session.id == session_id) {
        session.finish_inference();
    }
}

pub(crate) fn spawn_idle_reaper(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            let (session_id, wake_at) = {
                let state = app.state::<ManagedRuntime>();
                let current = state.lock().await;
                match current.as_ref() {
                    Some(session) if !session.generation_active => {
                        (session.id, session.last_activity + DEFAULT_IDLE_UNLOAD)
                    }
                    Some(session) => (session.id, Instant::now() + IDLE_REAPER_POLL),
                    None => (0, Instant::now() + IDLE_REAPER_POLL),
                }
            };

            tokio::time::sleep_until(tokio::time::Instant::from_std(wake_at)).await;

            let state = app.state::<ManagedRuntime>();
            let mut current = state.lock().await;
            let should_unload = current.as_ref().is_some_and(|session| {
                session.id == session_id
                    && idle_expired(
                        session.last_activity,
                        Instant::now(),
                        session.generation_active,
                    )
            });
            if should_unload {
                if let Some(mut session) = current.take() {
                    let _ = session.runtime.stop();
                }
            }
        }
    });
}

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

fn resources(
    app: AppHandle,
    model: &Path,
    projector: Option<&Path>,
) -> Result<Resources, &'static str> {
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
    let res = Resources::new(&dir, model).map_err(|_| "runtime resources unavailable")?;
    match projector {
        Some(path) => res
            .with_projector(path)
            .map_err(|_| "projector resources unavailable"),
        None => Ok(res),
    }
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
    let (files, lease, projector) =
        tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
            crate::memory_pressure::before_model_load()?;
            let lease = manager
                .lease(qevu_models::ArtifactId::Text)
                .map_err(|e| e.to_string())?;
            let projector = manager.lease(qevu_models::ArtifactId::Projector).ok();
            let proj_path = projector.as_ref().map(|p| p.path());
            Ok((resources(app, lease.path(), proj_path)?, lease, projector))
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
    Ok(Session::new(runtime, lease, projector))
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

fn evaluate_vision_capabilities(
    projector_installed: bool,
    active_session: Option<(bool, bool)>,
) -> VisionCapabilities {
    let runtime_vision_ready = match active_session {
        Some((true, supports_vision)) => supports_vision,
        Some((false, supports_vision)) => supports_vision || projector_installed,
        None => projector_installed,
    };
    let reason = if !projector_installed {
        Some("Optional Vision projector (gemma-4-E2B-it-mmproj.gguf) is not installed. Image mode cannot silently fall back to text.".into())
    } else if !runtime_vision_ready {
        Some("The loaded model runtime did not enable vision support.".into())
    } else {
        None
    };
    VisionCapabilities {
        projector_installed,
        runtime_vision_ready,
        reason,
    }
}

#[tauri::command]
pub(crate) async fn vision_capabilities(
    models: State<'_, crate::models::Models>,
    state: State<'_, ManagedRuntime>,
) -> Result<VisionCapabilities, String> {
    let manager = models.manager.clone();
    let projector_installed = tauri::async_runtime::spawn_blocking(move || {
        manager
            .status(qevu_models::ArtifactId::Projector)
            .is_ok_and(|status| status == qevu_models::Status::Ready)
    })
    .await
    .map_err(|_| "model inspection failed".to_owned())?;
    let active_session = state.try_lock().ok().and_then(|mut guard| {
        guard.as_mut().and_then(|s| {
            if matches!(s.runtime.status(), Status::Stopped | Status::Failed(_)) {
                None
            } else {
                Some((s.has_loaded_projector(), s.runtime.supports_vision()))
            }
        })
    });
    Ok(evaluate_vision_capabilities(
        projector_installed,
        active_session,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_expiration_uses_the_ten_minute_boundary() {
        let started = Instant::now();
        assert!(!idle_expired(
            started,
            started + DEFAULT_IDLE_UNLOAD - Duration::from_secs(1),
            false,
        ));
        assert!(idle_expired(started, started + DEFAULT_IDLE_UNLOAD, false,));
    }

    #[test]
    fn refreshed_activity_defers_expiration() {
        let started = Instant::now();
        let refreshed = started + DEFAULT_IDLE_UNLOAD - Duration::from_secs(1);
        assert!(!idle_expired(
            refreshed,
            started + DEFAULT_IDLE_UNLOAD,
            false,
        ));
    }

    #[test]
    fn active_generation_blocks_expiration_at_the_boundary() {
        let started = Instant::now();
        assert!(!idle_expired(started, started + DEFAULT_IDLE_UNLOAD, true,));
    }

    #[test]
    fn vision_capabilities_enable_cold_start_and_reload_when_projector_installed() {
        let cold = evaluate_vision_capabilities(true, None);
        assert!(cold.projector_installed);
        assert!(cold.runtime_vision_ready);
        assert!(cold.reason.is_none());

        let text_only_running = evaluate_vision_capabilities(true, Some((false, false)));
        assert!(text_only_running.runtime_vision_ready);
    }

    #[test]
    fn vision_capabilities_reject_when_projector_missing_or_runtime_refused() {
        let missing = evaluate_vision_capabilities(false, None);
        assert!(!missing.projector_installed);
        assert!(!missing.runtime_vision_ready);
        assert!(missing.reason.as_deref().unwrap().contains("mmproj"));

        let refused = evaluate_vision_capabilities(true, Some((true, false)));
        assert!(!refused.runtime_vision_ready);
        assert!(refused.reason.is_some());
    }
}

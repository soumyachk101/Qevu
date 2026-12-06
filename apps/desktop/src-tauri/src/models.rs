//! [INPUT]: Main-window requests and native confirmation or file selection.
//! [OUTPUT]: Verified installation, inventory, transfer progress and cancellation.
//! [POS]: Keeps native paths, grants and model locks in the desktop host.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_models::{
    ApprovedFile, ArtifactId, Cancellation, DownloadGrant, ModelManager, Progress, Status,
};
use rfd::{AsyncFileDialog, AsyncMessageDialog, MessageButtons, MessageDialogResult};
use serde::Serialize;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, State, WebviewWindow};
use tokio::sync::Semaphore;

pub(crate) struct Models {
    pub manager: Arc<ModelManager>,
    active: [Mutex<Option<Cancellation>>; 2],
    listing: Arc<Semaphore>,
}

impl Models {
    pub fn new(manager: ModelManager) -> Self {
        Self {
            manager: Arc::new(manager),
            active: Default::default(),
            listing: Arc::new(Semaphore::new(1)),
        }
    }

    fn slot(&self, id: ArtifactId) -> &Mutex<Option<Cancellation>> {
        &self.active[match id {
            ArtifactId::Text => 0,
            ArtifactId::Projector => 1,
        }]
    }
}

struct Transfer<'a> {
    slot: &'a Mutex<Option<Cancellation>>,
    cancel: Cancellation,
}

impl<'a> Transfer<'a> {
    fn begin(models: &'a Models, id: ArtifactId) -> Result<Self, String> {
        let slot = models.slot(id);
        let mut current = slot.lock().map_err(|_| "model state unavailable")?;
        if current.is_some() {
            return Err("Busy".into());
        }
        let cancel = Cancellation::default();
        *current = Some(cancel.clone());
        Ok(Self { slot, cancel })
    }
}

impl Drop for Transfer<'_> {
    fn drop(&mut self) {
        self.cancel.cancel();
        if let Ok(mut active) = self.slot.lock() {
            active.take();
        }
    }
}

#[derive(Serialize)]
pub(crate) struct ModelRow {
    role: ArtifactId,
    name: String,
    bytes: u64,
    sha256: String,
    license: String,
    status: Status,
}

#[tauri::command]
pub(crate) async fn model_list(models: State<'_, Models>) -> Result<Vec<ModelRow>, String> {
    let manager = models.manager.clone();
    let permit = models
        .listing
        .clone()
        .try_acquire_owned()
        .map_err(|_| "Busy")?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        manager
            .list()
            .iter()
            .map(|s| {
                Ok(ModelRow {
                    role: s.role,
                    name: s.name.clone(),
                    bytes: s.bytes,
                    sha256: s.sha256.clone(),
                    license: manager.manifest().license_id.clone(),
                    status: manager.status(s.role).map_err(|e| e.to_string())?,
                })
            })
            .collect()
    })
    .await
    .map_err(|_| "inventory worker stopped")?
}

fn updates(channel: Channel<Progress>, cancel: Cancellation) -> impl FnMut(Progress) {
    let mut previous = None;
    move |progress| {
        let now = Instant::now();
        if previous.is_none_or(|(phase, last)| {
            phase != progress.phase || now.duration_since(last) >= Duration::from_millis(150)
        }) || progress.completed == progress.total
        {
            previous = Some((progress.phase, now));
            if channel.send(progress).is_err() {
                cancel.cancel();
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn model_download(
    window: WebviewWindow,
    models: State<'_, Models>,
    id: ArtifactId,
    progress: Channel<Progress>,
) -> Result<(), String> {
    let job = Transfer::begin(&models, id)?;
    let manager = models.manager.clone();
    let spec = manager
        .list()
        .iter()
        .find(|f| f.role == id)
        .ok_or("unknown model")?;
    let allow = AsyncMessageDialog::new().set_parent(&window).set_title("Download model from Hugging Face?")
        .set_description(format!("Qevu will download {} ({} bytes) from Hugging Face and verify its SHA-256 before installation.", spec.name, spec.bytes))
        .set_buttons(MessageButtons::YesNo).show().await;
    if allow != MessageDialogResult::Yes {
        return Err("Cancelled".into());
    }
    let cancel = job.cancel.clone();
    tauri::async_runtime::spawn_blocking(move || {
        tauri::async_runtime::block_on(manager.download(
            DownloadGrant::host_approved(id),
            &cancel,
            updates(progress, cancel.clone()),
        ))
    })
    .await
    .map_err(|_| "download worker stopped")?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn model_import(
    window: WebviewWindow,
    models: State<'_, Models>,
    id: ArtifactId,
    progress: Channel<Progress>,
) -> Result<(), String> {
    let job = Transfer::begin(&models, id)?;
    let selected = AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("Import verified model")
        .add_filter("GGUF model", &["gguf"])
        .pick_file()
        .await
        .ok_or("Cancelled")?;
    let manager = models.manager.clone();
    let cancel = job.cancel.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let file = ApprovedFile::open(selected.path())?;
        manager.import(id, file, &cancel, updates(progress, cancel.clone()))
    })
    .await
    .map_err(|_| "import worker stopped")?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn model_cancel(models: State<'_, Models>, id: ArtifactId) -> Result<(), String> {
    let slot = models
        .slot(id)
        .lock()
        .map_err(|_| "model state unavailable")?;
    slot.as_ref().ok_or("No active transfer")?.cancel();
    Ok(())
}

#[tauri::command]
pub(crate) async fn model_remove(
    window: WebviewWindow,
    models: State<'_, Models>,
    id: ArtifactId,
) -> Result<(), String> {
    let _job = Transfer::begin(&models, id)?;
    let manager = models.manager.clone();
    let spec = manager
        .list()
        .iter()
        .find(|f| f.role == id)
        .ok_or("unknown model")?;
    let allow = AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title("Remove model files?")
        .set_description(format!(
            "Delete {} and any partial download from this installation?",
            spec.name
        ))
        .set_buttons(MessageButtons::YesNo)
        .show()
        .await;
    if allow != MessageDialogResult::Yes {
        return Err("Cancelled".into());
    }
    tauri::async_runtime::spawn_blocking(move || manager.remove(id))
        .await
        .map_err(|_| "model worker stopped")?
        .map_err(|e| e.to_string())
}

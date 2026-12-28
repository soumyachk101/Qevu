//! [INPUT]: Main-window catalog IDs, legacy artifact roles and native consent.
//! [OUTPUT]: Verified inventory, transfer channels, cancellation, retry and removal.
//! [POS]: Resolves IDs before allocating work. Only qevu-models selects artifact destinations.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::{conversations::Conversations, runtime::ManagedRuntime};
use qevu_models::{
    ApprovedFile, Artifact, ArtifactId, Cancellation, DownloadGrant, ModelManager, Progress, Status,
};
use rfd::{AsyncFileDialog, AsyncMessageDialog, MessageButtons, MessageDialogResult};
use serde::Serialize;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, State, WebviewWindow};
use tokio::sync::Semaphore;

pub(crate) fn restore_selection(
    manager: &ModelManager,
    store: &mut qevu_storage::Store,
) -> Result<(), Box<dyn std::error::Error>> {
    if let Some(id) = store.selected_model()? {
        match manager.has_model_file(&id) {
            Ok(true) | Err(qevu_models::Error::Busy) => {}
            Ok(false) | Err(qevu_models::Error::UnknownModel) => store.clear_selected_model(&id)?,
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

pub(crate) struct Models {
    pub manager: Arc<ModelManager>,
    active: [Mutex<Option<Active>>; 2],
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

    fn slot(&self, role: ArtifactId) -> &Mutex<Option<Active>> {
        &self.active[match role {
            ArtifactId::Text => 0,
            ArtifactId::Projector => 1,
        }]
    }

    fn cancel(&self, id: &str) -> Result<(), String> {
        let target = Target::resolve(&self.manager, id)?;
        let mut slot = self
            .slot(target.file.role)
            .lock()
            .map_err(|_| "model state unavailable")?;
        let active = slot
            .as_mut()
            .filter(|job| job.id == target.id)
            .ok_or("No active transfer")?;
        if let Some(cancel) = active.cancel.take() {
            cancel.cancel();
        }
        Ok(())
    }
}

struct Target<'a> {
    id: &'a str,
    file: &'a Artifact,
}

impl<'a> Target<'a> {
    fn resolve(manager: &'a ModelManager, id: &str) -> Result<Self, String> {
        if id == "projector" {
            let file = manager
                .list()
                .iter()
                .find(|file| file.role == ArtifactId::Projector)
                .ok_or("UnknownModel")?;
            return Ok(Self {
                id: "projector",
                file,
            });
        }
        let model = if id == "text" {
            manager.manifest()
        } else {
            manager.model(id).map_err(|e| e.to_string())?
        };
        Ok(Self {
            id: &model.model_id,
            file: model.text(),
        })
    }
}

struct Active {
    id: String,
    cancel: Option<Cancellation>,
}

struct Transfer<'a> {
    slot: &'a Mutex<Option<Active>>,
    cancel: Cancellation,
}

impl<'a> Transfer<'a> {
    fn begin(models: &'a Models, target: &Target<'_>) -> Result<Self, String> {
        let slot = models.slot(target.file.role);
        let mut current = slot.lock().map_err(|_| "model state unavailable")?;
        if current.is_some() {
            return Err("Busy".into());
        }
        let cancel = Cancellation::default();
        *current = Some(Active {
            id: target.id.to_owned(),
            cancel: Some(cancel.clone()),
        });
        Ok(Self { slot, cancel })
    }

    // Cancellation during a consent dialog or disk reservation must survive token replacement.
    fn bind(&mut self, cancel: Cancellation) -> Result<(), String> {
        let mut current = self.slot.lock().map_err(|_| "model state unavailable")?;
        let token = current
            .as_mut()
            .and_then(|job| job.cancel.as_mut())
            .ok_or("Cancelled")?;
        *token = cancel.clone();
        self.cancel = cancel;
        Ok(())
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CatalogRow {
    file_name: String,
    id: String,
    publisher: String,
    quantization: Option<String>,
    qualification_status: Option<String>,
    supports_system_role: Option<bool>,
    #[serde(flatten)]
    artifact: ModelRow,
}

async fn inventory<T: Send + 'static>(
    models: &Models,
    read: impl FnOnce(&ModelManager) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let manager = models.manager.clone();
    let permit = models
        .listing
        .clone()
        .try_acquire_owned()
        .map_err(|_| "Busy")?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        read(&manager)
    })
    .await
    .map_err(|_| "inventory worker stopped")?
}

#[tauri::command]
pub(crate) async fn model_list(models: State<'_, Models>) -> Result<Vec<ModelRow>, String> {
    inventory(&models, |manager| {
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
}

fn catalog(manager: &ModelManager) -> Result<Vec<CatalogRow>, String> {
    let mut rows = Vec::new();
    for model in manager.catalog() {
        let file = model.text();
        rows.push(CatalogRow {
            id: model.model_id.clone(),
            file_name: file.name.clone(),
            publisher: model.publisher.clone(),
            quantization: Some(model.quantization.clone()),
            qualification_status: model.qualification_status.clone(),
            supports_system_role: model.candidate_capabilities.supports_system_role,
            artifact: ModelRow {
                role: file.role,
                name: model.model_name.clone(),
                bytes: file.bytes,
                sha256: file.sha256.clone(),
                license: model.license_id.clone(),
                status: manager
                    .model_status(&model.model_id)
                    .map_err(|e| e.to_string())?,
            },
        });
    }
    let projector = Target::resolve(manager, "projector")?;
    rows.push(CatalogRow {
        id: projector.id.to_owned(),
        file_name: projector.file.name.clone(),
        publisher: manager.manifest().publisher.clone(),
        quantization: None,
        qualification_status: None,
        supports_system_role: None,
        artifact: ModelRow {
            role: projector.file.role,
            name: projector.file.name.clone(),
            bytes: projector.file.bytes,
            sha256: projector.file.sha256.clone(),
            license: manager.manifest().license_id.clone(),
            status: manager
                .status(projector.file.role)
                .map_err(|e| e.to_string())?,
        },
    });
    Ok(rows)
}

#[tauri::command]
pub(crate) async fn model_catalog(models: State<'_, Models>) -> Result<Vec<CatalogRow>, String> {
    inventory(&models, catalog).await
}

#[tauri::command]
pub(crate) async fn model_installed(models: State<'_, Models>) -> Result<Vec<CatalogRow>, String> {
    let mut rows = inventory(&models, catalog).await?;
    rows.retain(|row| row.artifact.status == Status::Ready);
    Ok(rows)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransferProgress {
    #[serde(skip_serializing_if = "Option::is_none")]
    model_id: Option<String>,
    #[serde(flatten)]
    progress: Progress,
}

fn updates(
    channel: Channel<TransferProgress>,
    cancel: Cancellation,
    id: String,
) -> impl FnMut(Progress) {
    let mut previous = None;
    move |progress| {
        let now = Instant::now();
        if previous.is_none_or(|(phase, last)| {
            phase != progress.phase || now.duration_since(last) >= Duration::from_millis(150)
        }) || progress.completed == progress.total
        {
            previous = Some((progress.phase, now));
            let event = TransferProgress {
                model_id: (!matches!(id.as_str(), "text" | "projector")).then(|| id.clone()),
                progress,
            };
            if channel.send(event).is_err() {
                cancel.cancel();
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn model_download(
    window: WebviewWindow,
    models: State<'_, Models>,
    id: String,
    progress: Channel<TransferProgress>,
) -> Result<(), String> {
    let target = Target::resolve(&models.manager, &id)?;
    let mut job = Transfer::begin(&models, &target)?;
    let role = target.file.role;
    let allow = AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title("Download model from Hugging Face?")
        .set_description(format!(
            "Qevu will download {} ({} bytes) from Hugging Face and verify its SHA-256 before installation.",
            target.file.name, target.file.bytes
        ))
        .set_buttons(MessageButtons::YesNo)
        .show()
        .await;
    if allow != MessageDialogResult::Yes {
        return Err("Cancelled".into());
    }
    let manager = models.manager.clone();
    let download = if role == ArtifactId::Text {
        let manager = manager.clone();
        let model_id = target.id.to_owned();
        let download =
            tauri::async_runtime::spawn_blocking(move || manager.approve_model_download(&model_id))
                .await
                .map_err(|_| "download worker stopped")?
                .map_err(|e| e.to_string())?;
        job.bind(download.cancellation())?;
        Some(download)
    } else {
        None
    };
    let cancel = job.cancel.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut send = updates(progress, cancel.clone(), id);
        tauri::async_runtime::block_on(async {
            match download {
                Some(job) => job.download(|event| send(event.progress)).await,
                None => {
                    manager
                        .download(DownloadGrant::host_approved(role), &cancel, send)
                        .await
                }
            }
        })
    })
    .await
    .map_err(|_| "download worker stopped")?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn model_retry(
    window: WebviewWindow,
    models: State<'_, Models>,
    id: String,
    progress: Channel<TransferProgress>,
) -> Result<(), String> {
    model_download(window, models, id, progress).await
}

#[tauri::command]
pub(crate) async fn model_import(
    window: WebviewWindow,
    models: State<'_, Models>,
    id: String,
    progress: Channel<TransferProgress>,
) -> Result<(), String> {
    let target = Target::resolve(&models.manager, &id)?;
    let job = Transfer::begin(&models, &target)?;
    let role = target.file.role;
    let model_id = target.id.to_owned();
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
        let mut send = updates(progress, cancel.clone(), id);
        match role {
            ArtifactId::Text => {
                manager.import_model(&model_id, file, &cancel, |event| send(event.progress))
            }
            ArtifactId::Projector => manager.import(role, file, &cancel, send),
        }
    })
    .await
    .map_err(|_| "import worker stopped")?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn model_cancel(models: State<'_, Models>, id: String) -> Result<(), String> {
    models.cancel(&id)
}

#[tauri::command]
pub(crate) async fn model_remove(
    window: WebviewWindow,
    models: State<'_, Models>,
    runtime: State<'_, ManagedRuntime>,
    db: State<'_, Conversations>,
    id: String,
) -> Result<(), String> {
    let target = Target::resolve(&models.manager, &id)?;
    let mut job = Transfer::begin(&models, &target)?;
    let allow = AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title("Remove model files?")
        .set_description(format!(
            "Delete {} and any partial download from this installation?",
            target.file.name
        ))
        .set_buttons(MessageButtons::YesNo)
        .show()
        .await;
    if allow != MessageDialogResult::Yes {
        return Err("Cancelled".into());
    }
    job.bind(Cancellation::default())?;
    let _guard = runtime.try_lock().map_err(|_| "runtime busy")?;
    let manager = models.manager.clone();
    let role = target.file.role;
    let model_id = target.id.to_owned();
    tauri::async_runtime::spawn_blocking(move || match role {
        ArtifactId::Text => manager.remove_model(&model_id),
        ArtifactId::Projector => manager.remove(role),
    })
    .await
    .map_err(|_| "model worker stopped")?
    .map_err(|e| e.to_string())?;
    if role == ArtifactId::Text {
        db.store(false)
            .and_then(|mut store| store.clear_selected_model(target.id))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_forgets_unknown_or_missing_selections_without_installing_them() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let manager = ModelManager::open(&root).unwrap();
        let mut store = qevu_storage::Store::open(&root.join("workspace.sqlite3")).unwrap();
        let id = &manager.catalog()[1].model_id;
        for invalid in ["removed/model", id.as_str()] {
            store.set_selected_model(invalid).unwrap();
            restore_selection(&manager, &mut store).unwrap();
            assert_eq!(store.selected_model().unwrap(), None);
        }
        assert_eq!(manager.model_status(id).unwrap(), Status::Missing);
    }

    #[test]
    fn only_catalog_ids_and_legacy_roles_resolve() {
        let dir = tempfile::tempdir().unwrap();
        let manager = ModelManager::open(&dir.path().canonicalize().unwrap()).unwrap();
        for id in [
            "",
            "../model",
            "a/b/c",
            "https://example.test",
            "text\0",
            "Text",
        ] {
            assert!(matches!(Target::resolve(&manager, id), Err(e) if e == "UnknownModel"));
        }
        assert_eq!(
            Target::resolve(&manager, "text").unwrap().id,
            manager.manifest().model_id
        );
        let rows = catalog(&manager).unwrap();
        assert_eq!(rows.len(), manager.catalog().len() + 1);
        assert!(rows
            .iter()
            .all(|row| row.artifact.status == Status::Missing));
    }

    #[test]
    fn cancel_matches_the_target_and_does_not_cancel_a_retry() {
        let dir = tempfile::tempdir().unwrap();
        let models = Models::new(ModelManager::open(&dir.path().canonicalize().unwrap()).unwrap());
        let target = Target::resolve(&models.manager, "text").unwrap();
        let mut transfer = Transfer::begin(&models, &target).unwrap();
        assert!(models
            .cancel(&models.manager.catalog()[1].model_id)
            .is_err());
        assert!(Transfer::begin(&models, &target).is_err());
        models.cancel(target.id).unwrap();
        assert_eq!(
            transfer.bind(Cancellation::default()).unwrap_err(),
            "Cancelled"
        );
        drop(transfer);
        let mut retry = Transfer::begin(&models, &target).unwrap();
        retry.bind(Cancellation::default()).unwrap();
    }
}

//! [INPUT]: Project names, UUIDs, native file/folder selections, and explicit excludes.
//! [OUTPUT]: Scoped project CRUD, preview-before-index, bounded imports, source listing, and source view.
//! [POS]: Enforces path/UUID validation and bounded indexing concurrency in the native host.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::conversations::Conversations;
use qevu_retrieval::security::{ensure_safe_path, MAX_FILES_PER_IMPORT};
use qevu_retrieval::{
    Error as RetrievalError, ImportPreview, ImportReport, Project, ProjectIndex, ProjectSource,
    SourceView,
};
use qevu_storage::Uuid;
use rfd::AsyncFileDialog;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{State, WebviewWindow};
use tokio::sync::Semaphore;

pub(crate) struct Projects {
    pub index: Arc<ProjectIndex>,
    import_gate: Arc<Semaphore>,
}

impl Default for Projects {
    fn default() -> Self {
        Self {
            index: Arc::new(ProjectIndex::new()),
            import_gate: Arc::new(Semaphore::new(1)),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviewEnvelope {
    selected_paths: Vec<String>,
    #[serde(flatten)]
    preview: ImportPreview,
}

fn parse_uuid(raw: &str, label: &str) -> Result<Uuid, String> {
    Uuid::parse_str(raw.trim()).map_err(|_| format!("Invalid {label}"))
}

fn validate_paths(paths: &[String]) -> Result<Vec<PathBuf>, String> {
    if paths.is_empty() || paths.len() > MAX_FILES_PER_IMPORT {
        return Err("Invalid path list".into());
    }
    let mut validated = Vec::with_capacity(paths.len());
    for raw in paths {
        if raw.contains('\0') || raw.trim().is_empty() {
            return Err("UnsafePath".into());
        }
        let path = PathBuf::from(raw);
        ensure_safe_path(&path).map_err(|e| match e {
            RetrievalError::NotFound => "Missing".to_owned(),
            _ => "UnsafePath".to_owned(),
        })?;
        validated.push(path);
    }
    Ok(validated)
}

fn validate_excludes(excludes: Option<Vec<String>>) -> Result<Vec<String>, String> {
    let list = excludes.unwrap_or_default();
    if list.len() > MAX_FILES_PER_IMPORT {
        return Err("Too many exclusions".into());
    }
    for item in &list {
        if item.contains('\0') || item.trim().is_empty() || item.len() > 512 {
            return Err("Invalid exclusion".into());
        }
    }
    Ok(list)
}

fn map_err(err: RetrievalError) -> String {
    match err {
        RetrievalError::UnsafePath => "UnsafePath".into(),
        RetrievalError::NotFound => "NotFound".into(),
        RetrievalError::OversizedFile => "OversizedFile".into(),
        RetrievalError::TooManyFiles => "TooManyFiles".into(),
        RetrievalError::BinaryFile => "BinaryFile".into(),
        RetrievalError::SecretDetected => "SecretDetected".into(),
        RetrievalError::UnsafeDocument => "UnsafeDocument".into(),
        RetrievalError::MalformedDocument => "MalformedDocument".into(),
        RetrievalError::ResourceLimit => "ResourceLimit".into(),
        RetrievalError::TemporaryStore => "TemporaryStore".into(),
        RetrievalError::InvalidInput => "InvalidInput".into(),
        RetrievalError::Storage => "Storage".into(),
    }
}

#[tauri::command]
pub(crate) async fn project_create(
    conversations: State<'_, Conversations>,
    projects: State<'_, Projects>,
    name: String,
) -> Result<Project, String> {
    let store = conversations.selected(false).clone();
    let index = projects.index.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = store.lock().map_err(|_| "Storage".to_owned())?;
        index.create_project(&mut db, &name).map_err(map_err)
    })
    .await
    .map_err(|_| "Project worker stopped".to_owned())?
}

#[tauri::command]
pub(crate) async fn project_list(
    conversations: State<'_, Conversations>,
    projects: State<'_, Projects>,
) -> Result<Vec<Project>, String> {
    let store = conversations.selected(false).clone();
    let index = projects.index.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let db = store.lock().map_err(|_| "Storage".to_owned())?;
        index.list_projects(&db).map_err(map_err)
    })
    .await
    .map_err(|_| "Project worker stopped".to_owned())?
}

#[tauri::command]
pub(crate) async fn project_delete(
    conversations: State<'_, Conversations>,
    projects: State<'_, Projects>,
    project_id: String,
) -> Result<(), String> {
    let id = parse_uuid(&project_id, "project")?;
    let store = conversations.selected(false).clone();
    let index = projects.index.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = store.lock().map_err(|_| "Storage".to_owned())?;
        index.delete_project(&mut db, id).map_err(map_err)
    })
    .await
    .map_err(|_| "Project worker stopped".to_owned())?
}

#[tauri::command]
pub(crate) async fn project_preview(
    window: WebviewWindow,
    projects: State<'_, Projects>,
    paths: Option<Vec<String>>,
    pick_mode: Option<String>,
    excludes: Option<Vec<String>>,
) -> Result<PreviewEnvelope, String> {
    let excludes = validate_excludes(excludes)?;
    let chosen: Vec<String> = match paths {
        Some(explicit) => explicit,
        None => {
            let dialog = AsyncFileDialog::new()
                .set_parent(&window)
                .set_title("Select documents or folder for project");
            if pick_mode.as_deref() == Some("folder") {
                let folder = dialog.pick_folder().await.ok_or("Cancelled")?;
                vec![folder.path().to_string_lossy().into_owned()]
            } else {
                let files = dialog.pick_files().await.ok_or("Cancelled")?;
                files
                    .into_iter()
                    .map(|f| f.path().to_string_lossy().into_owned())
                    .collect()
            }
        }
    };
    let validated = validate_paths(&chosen)?;
    let index = projects.index.clone();
    let preview = tauri::async_runtime::spawn_blocking(move || {
        index.preview(&validated, &excludes).map_err(map_err)
    })
    .await
    .map_err(|_| "Preview worker stopped".to_owned())??;
    Ok(PreviewEnvelope {
        selected_paths: chosen,
        preview,
    })
}

#[tauri::command]
pub(crate) async fn project_import(
    conversations: State<'_, Conversations>,
    projects: State<'_, Projects>,
    project_id: String,
    paths: Vec<String>,
    excludes: Option<Vec<String>>,
) -> Result<ImportReport, String> {
    let id = parse_uuid(&project_id, "project")?;
    let validated = validate_paths(&paths)?;
    let excludes = validate_excludes(excludes)?;
    let permit = projects
        .import_gate
        .clone()
        .try_acquire_owned()
        .map_err(|_| "Busy".to_owned())?;
    let store = conversations.selected(false).clone();
    let index = projects.index.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let mut db = store.lock().map_err(|_| "Storage".to_owned())?;
        index
            .import_paths(&mut db, id, &validated, &excludes)
            .map_err(map_err)
    })
    .await
    .map_err(|_| "Import worker stopped".to_owned())?
}

#[tauri::command]
pub(crate) async fn project_sources(
    conversations: State<'_, Conversations>,
    projects: State<'_, Projects>,
    project_id: String,
) -> Result<Vec<ProjectSource>, String> {
    let id = parse_uuid(&project_id, "project")?;
    let store = conversations.selected(false).clone();
    let index = projects.index.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let db = store.lock().map_err(|_| "Storage".to_owned())?;
        index.list_sources(&db, id).map_err(map_err)
    })
    .await
    .map_err(|_| "Project worker stopped".to_owned())?
}

#[tauri::command]
pub(crate) async fn project_source_open(
    conversations: State<'_, Conversations>,
    projects: State<'_, Projects>,
    project_id: String,
    document_id: String,
    page: Option<u32>,
    line_start: Option<usize>,
    line_end: Option<usize>,
) -> Result<SourceView, String> {
    let pid = parse_uuid(&project_id, "project")?;
    let did = parse_uuid(&document_id, "document")?;
    if let (Some(start), Some(end)) = (line_start, line_end) {
        if start == 0 || end < start {
            return Err("InvalidInput".into());
        }
    }
    let store = conversations.selected(false).clone();
    let index = projects.index.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let db = store.lock().map_err(|_| "Storage".to_owned())?;
        index
            .open_source(&db, pid, did, page, line_start, line_end)
            .map_err(map_err)
    })
    .await
    .map_err(|_| "Project worker stopped".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_uuids_and_unsafe_paths() {
        assert!(parse_uuid("not-a-uuid", "project").is_err());
        assert!(validate_paths(&[]).is_err());
        assert!(validate_paths(&["relative/path.txt".into()]).is_err());
        assert!(validate_paths(&["/tmp/../etc/passwd".into()]).is_err());
        assert!(validate_paths(&["/tmp/bad\0.txt".into()]).is_err());
    }
}

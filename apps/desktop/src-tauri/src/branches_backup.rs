//! [INPUT]: App-owned workspace and archives, conversation Store, runtime lock and passphrase.
//! [OUTPUT]: Branch CRUD, sanitized plaintext export, encrypted backup creation, listing, and staged restore.
//! [POS]: Validates archive filenames inside app-local backups without trusting arbitrary renderer paths.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::{chat_run::Coordinator, conversations::Conversations};
use qevu_storage::{
    stage_and_restore_backup, BackupManifest, Error, ExportFormat, Store, Uuid,
    PLAINTEXT_EXPORT_WARNING,
};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BranchRow {
    id: String,
    conversation_id: String,
    ancestor_message_id: Option<String>,
    ancestor_ordinal: Option<i64>,
    is_root: bool,
    own_messages: usize,
    created_at: i64,
    preview: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportPayload {
    warning: &'static str,
    format: &'static str,
    content: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupResult {
    archive_name: String,
    manifest: BackupManifest,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupEntry {
    archive_name: String,
    bytes: u64,
    modified_at_ms: i64,
}

fn backup_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "Storage".to_owned())?
        .join("backups");
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&dir).map_err(|_| "Storage".to_owned())?;
    Ok(dir)
}

fn validate_archive_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty()
        || name.len() > 96
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || name.contains('\0')
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("Invalid backup filename".into());
    }
    let normalized = if name.ends_with(".qvbak") {
        name.to_owned()
    } else {
        format!("{name}.qvbak")
    };
    if normalized == ".qvbak" || normalized.starts_with('.') {
        return Err("Invalid backup filename".into());
    }
    Ok(normalized)
}

#[tauri::command(async)]
pub(crate) fn branch_list(
    state: State<'_, Conversations>,
    temporary: bool,
    conversation_id: String,
) -> Result<Vec<BranchRow>, String> {
    let conv = Uuid::parse_str(&conversation_id).map_err(|_| Error::InvalidInput.to_string())?;
    let rows = state
        .store(temporary)
        .and_then(|store| store.branches(conv))
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|b| BranchRow {
            id: b.id.to_string(),
            conversation_id: b.conversation_id.to_string(),
            ancestor_message_id: b.ancestor_message_id.map(|id| id.to_string()),
            ancestor_ordinal: b.ancestor_ordinal,
            is_root: b.is_root,
            own_messages: b.own_messages,
            created_at: b.created_at,
            preview: b.preview,
        })
        .collect())
}

#[tauri::command(async)]
pub(crate) fn branch_create(
    state: State<'_, Conversations>,
    temporary: bool,
    conversation_id: String,
    ancestor_message_id: String,
) -> Result<String, String> {
    let conv = Uuid::parse_str(&conversation_id).map_err(|_| Error::InvalidInput.to_string())?;
    let ancestor =
        Uuid::parse_str(&ancestor_message_id).map_err(|_| Error::InvalidInput.to_string())?;
    state
        .store(temporary)
        .and_then(|mut store| store.create_branch(conv, ancestor))
        .map(|id| id.to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub(crate) fn branch_delete(
    state: State<'_, Conversations>,
    temporary: bool,
    conversation_id: String,
    branch_id: String,
) -> Result<(), String> {
    let conv = Uuid::parse_str(&conversation_id).map_err(|_| Error::InvalidInput.to_string())?;
    let branch = Uuid::parse_str(&branch_id).map_err(|_| Error::InvalidInput.to_string())?;
    state
        .store(temporary)
        .and_then(|mut store| store.delete_branch(conv, branch))
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub(crate) fn branch_export(
    state: State<'_, Conversations>,
    temporary: bool,
    conversation_id: String,
    branch_id: String,
    format: String,
) -> Result<ExportPayload, String> {
    let conv = Uuid::parse_str(&conversation_id).map_err(|_| Error::InvalidInput.to_string())?;
    let branch = Uuid::parse_str(&branch_id).map_err(|_| Error::InvalidInput.to_string())?;
    let (fmt, label) = match format.as_str() {
        "markdown" => (ExportFormat::Markdown, "markdown"),
        "json" => (ExportFormat::Json, "json"),
        _ => return Err("Unsupported export format".into()),
    };
    let content = state
        .store(temporary)
        .and_then(|store| store.export_branch(conv, branch, fmt))
        .map_err(|e| e.to_string())?;
    Ok(ExportPayload {
        warning: PLAINTEXT_EXPORT_WARNING,
        format: label,
        content,
    })
}

#[tauri::command(async)]
pub(crate) fn backup_list(app: AppHandle) -> Result<Vec<BackupEntry>, String> {
    list_backups_in_dir(&backup_dir(&app)?)
}

fn list_backups_in_dir(dir: &Path) -> Result<Vec<BackupEntry>, String> {
    let mut entries = Vec::new();
    let rd = fs::read_dir(dir).map_err(|_| "Storage".to_owned())?;
    for item in rd {
        let Ok(item) = item else { continue };
        let path = item.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() || meta.file_type().is_symlink() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !name.ends_with(".qvbak") {
            continue;
        }
        let modified_at_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .and_then(|d| i64::try_from(d.as_millis()).ok())
            .unwrap_or(0);
        entries.push(BackupEntry {
            archive_name: name.to_owned(),
            bytes: meta.len(),
            modified_at_ms,
        });
    }
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.modified_at_ms));
    Ok(entries)
}

#[tauri::command(async)]
pub(crate) fn backup_export(
    app: AppHandle,
    state: State<'_, Conversations>,
    archive_name: String,
    passphrase: String,
) -> Result<BackupResult, String> {
    let name = validate_archive_name(&archive_name)?;
    let dir = backup_dir(&app)?;
    let archive_path = dir.join(&name);
    let version = app.package_info().version.to_string();
    let manifest = state
        .store(false)
        .and_then(|store| store.export_encrypted_backup(&archive_path, &passphrase, &version))
        .map_err(|e| e.to_string())?;
    Ok(BackupResult {
        archive_name: name,
        manifest,
    })
}

#[tauri::command(async)]
pub(crate) fn backup_restore(
    app: AppHandle,
    state: State<'_, Conversations>,
    coordinator: State<'_, Coordinator>,
    runtime: State<'_, crate::runtime::ManagedRuntime>,
    archive_name: String,
    passphrase: String,
) -> Result<BackupManifest, String> {
    let mut session = runtime.try_lock().map_err(|_| "runtime busy")?;
    if coordinator.is_busy() {
        return Err("Active run in progress".into());
    }
    let name = validate_archive_name(&archive_name)?;
    let archive_path = backup_dir(&app)?.join(&name);
    let manifest = restore_into_workspace(&state, &archive_path, &passphrase)?;
    // The restored database can select another model. Retire the old lease before the next turn.
    drop(session.take());
    Ok(manifest)
}

fn restore_into_workspace(
    state: &Conversations,
    archive_path: &Path,
    passphrase: &str,
) -> Result<BackupManifest, String> {
    let workspace_dir = state.workspace_dir().to_path_buf();
    let live_db = workspace_dir.join("conversations.sqlite3");
    let mut store = state.store(false).map_err(|e| e.to_string())?;
    // Release exclusive SQLite lock before staging/swapping the database file, then reopen live handle.
    let temp = Store::temporary().map_err(|e| e.to_string())?;
    let previous = std::mem::replace(&mut *store, temp);
    drop(previous);
    let restore_res = stage_and_restore_backup(archive_path, &workspace_dir, passphrase);
    let reopened = Store::open(&live_db).map_err(|e| e.to_string())?;
    *store = reopened;
    restore_res.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_archive_name_blocks_traversal_and_normalizes_extension() {
        assert_eq!(validate_archive_name("daily-1").unwrap(), "daily-1.qvbak");
        assert_eq!(
            validate_archive_name("daily-1.qvbak").unwrap(),
            "daily-1.qvbak"
        );
        assert!(validate_archive_name("../escape").is_err());
        assert!(validate_archive_name("dir/file").is_err());
        assert!(validate_archive_name("dir\\file").is_err());
        assert!(validate_archive_name(".hidden").is_err());
    }

    #[test]
    fn restore_into_workspace_reopens_store_on_error_and_success() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let ws = root.join("workspace");
        let backups = root.join("backups");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&backups).unwrap();

        let store = Store::open(&ws.join("conversations.sqlite3")).unwrap();
        let state = Conversations::new(store, ws.clone()).unwrap();

        let conv = state
            .store(false)
            .unwrap()
            .create_conversation("Original")
            .unwrap();
        let run = state
            .store(false)
            .unwrap()
            .start_run(conv, "First", "gemma-4-E2B-it")
            .unwrap();
        state
            .store(false)
            .unwrap()
            .finish_run(run.id, 0, "Answer", qevu_storage::Outcome::Completed, None)
            .unwrap();

        let archive = backups.join("snap.qvbak");
        state
            .store(false)
            .unwrap()
            .export_encrypted_backup(&archive, "passphrase-strong-123", "0.1.0")
            .unwrap();

        assert_eq!(list_backups_in_dir(&backups).unwrap().len(), 1);

        // Mutate live DB after backup.
        state
            .store(false)
            .unwrap()
            .create_conversation("After backup")
            .unwrap();

        // Wrong passphrase must fail AND keep reopened store intact.
        assert!(restore_into_workspace(&state, &archive, "wrong-passphrase").is_err());
        assert_eq!(
            state
                .store(false)
                .unwrap()
                .conversations(None, 10)
                .unwrap()
                .len(),
            2
        );

        // Correct passphrase restores pre-mutation state cleanly into live Store.
        restore_into_workspace(&state, &archive, "passphrase-strong-123").unwrap();
        let restored = state.store(false).unwrap().conversations(None, 10).unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].title, "Original");
    }
}

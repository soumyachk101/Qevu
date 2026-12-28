//! [INPUT]: The app-owned durable Store, a separate in-memory Store and typed chat requests.
//! [OUTPUT]: Dated conversation rows, history and synchronous run persistence for the streaming host.
//! [POS]: Selects the storage mode before accessing any conversation or run.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::projects::Projects;
use qevu_retrieval::VerifiedCitation;
use qevu_storage::{Error, Result as StoreResult, Role, RunState, Store, Uuid, MAX_PAGE};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::State;

pub(crate) struct Conversations {
    workspace_dir: PathBuf,
    durable: Arc<Mutex<Store>>,
    temporary: Arc<Mutex<Store>>,
}

impl Conversations {
    pub(crate) fn new(durable: Store, workspace_dir: PathBuf) -> StoreResult<Self> {
        Ok(Self {
            workspace_dir,
            durable: Arc::new(Mutex::new(durable)),
            temporary: Arc::new(Mutex::new(Store::temporary()?)),
        })
    }

    pub(crate) fn workspace_dir(&self) -> &Path {
        &self.workspace_dir
    }

    pub fn selected(&self, temporary: bool) -> &Arc<Mutex<Store>> {
        if temporary {
            &self.temporary
        } else {
            &self.durable
        }
    }

    pub(crate) fn store(&self, temporary: bool) -> StoreResult<MutexGuard<'_, Store>> {
        self.selected(temporary).lock().map_err(|_| Error::Storage)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConversationRow {
    id: String,
    title: String,
    updated_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryRow {
    id: String,
    ordinal: i64,
    role: &'static str,
    content: String,
    state: Option<&'static str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    citations: Vec<VerifiedCitation>,
}

#[tauri::command(async)]
pub(crate) fn chat_new(state: State<'_, Conversations>, temporary: bool) -> Result<String, String> {
    state
        .store(temporary)
        .and_then(|mut store| store.create_conversation("New chat"))
        .map(|id| id.to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub(crate) fn chat_list(
    state: State<'_, Conversations>,
    temporary: bool,
) -> Result<Vec<ConversationRow>, String> {
    let rows = state
        .store(temporary)
        .and_then(|store| store.conversations(None, MAX_PAGE))
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|c| ConversationRow {
            id: c.id.to_string(),
            title: c.title,
            updated_at: c.updated_at,
        })
        .collect())
}

#[tauri::command(async)]
pub(crate) fn chat_history(
    state: State<'_, Conversations>,
    projects: State<'_, Projects>,
    temporary: bool,
    conversation_id: String,
    after_ordinal: i64,
    branch_id: Option<String>,
) -> Result<Vec<HistoryRow>, String> {
    let id = Uuid::parse_str(&conversation_id).map_err(|_| Error::InvalidInput.to_string())?;
    let branch = match branch_id {
        Some(raw) if !raw.trim().is_empty() => {
            Uuid::parse_str(&raw).map_err(|_| Error::InvalidInput.to_string())?
        }
        _ => id,
    };
    let rows = state
        .store(temporary)
        .and_then(|store| {
            store.require_conversation(id)?;
            let messages = store.branch_history(id, branch, after_ordinal, MAX_PAGE)?;
            messages
                .into_iter()
                .map(|m| {
                    let citations = if !temporary && m.role == Role::Assistant {
                        projects
                            .index
                            .message_citations(&store, m.id)
                            .map_err(|_| Error::Storage)?
                    } else {
                        Vec::new()
                    };
                    Ok((m, citations))
                })
                .collect::<StoreResult<Vec<_>>>()
        })
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|(m, citations)| HistoryRow {
            id: m.id.to_string(),
            ordinal: m.ordinal,
            role: match m.role {
                Role::User => "user",
                Role::Assistant => "assistant",
            },
            content: m.content,
            state: m.run.map(|(_, state)| match state {
                RunState::Running => "running",
                RunState::Completed => "completed",
                RunState::Cancelled => "cancelled",
                RunState::Failed => "failed",
                RunState::Interrupted => "interrupted",
            }),
            citations,
        })
        .collect())
}

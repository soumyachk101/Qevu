//! [INPUT]: The app-owned durable Store, a separate in-memory Store and typed chat requests.
//! [OUTPUT]: Conversation commands and synchronous run persistence for the streaming host.
//! [POS]: Selects the storage mode before accessing any conversation or run.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_storage::{Error, Result as StoreResult, Role, RunState, Store, Uuid, MAX_PAGE};
use serde::Serialize;
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::State;

pub(crate) struct Conversations {
    durable: Arc<Mutex<Store>>,
    temporary: Arc<Mutex<Store>>,
}

impl Conversations {
    pub(crate) fn new(durable: Store) -> StoreResult<Self> {
        Ok(Self {
            durable: Arc::new(Mutex::new(durable)),
            temporary: Arc::new(Mutex::new(Store::temporary()?)),
        })
    }

    pub fn selected(&self, temporary: bool) -> &Arc<Mutex<Store>> {
        if temporary {
            &self.temporary
        } else {
            &self.durable
        }
    }

    fn store(&self, temporary: bool) -> StoreResult<MutexGuard<'_, Store>> {
        self.selected(temporary).lock().map_err(|_| Error::Storage)
    }
}

#[derive(Serialize)]
pub(crate) struct ConversationRow {
    id: String,
    title: String,
}

#[derive(Serialize)]
pub(crate) struct HistoryRow {
    ordinal: i64,
    role: &'static str,
    content: String,
    state: Option<&'static str>,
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
        })
        .collect())
}

#[tauri::command(async)]
pub(crate) fn chat_history(
    state: State<'_, Conversations>,
    temporary: bool,
    conversation_id: String,
    after_ordinal: i64,
) -> Result<Vec<HistoryRow>, String> {
    let id = Uuid::parse_str(&conversation_id).map_err(|_| Error::InvalidInput.to_string())?;
    let rows = state
        .store(temporary)
        .and_then(|store| {
            store.require_conversation(id)?;
            store.history(id, after_ordinal, MAX_PAGE)
        })
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|m| HistoryRow {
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
        })
        .collect())
}

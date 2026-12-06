//! [INPUT]: Conversations selects the store for a bounded literal search phrase.
//! [OUTPUT]: chat_search returns conversation IDs and titles in recency order.
//! [POS]: The native search boundary delegates matching to Store::search.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::conversations::Conversations;
use qevu_storage::{Error, MAX_PAGE};
use serde::Serialize;
use tauri::State;

#[derive(Serialize)]
pub(crate) struct SearchRow {
    id: String,
    title: String,
}

#[tauri::command(async)]
pub(crate) fn chat_search(
    state: State<'_, Conversations>,
    temporary: bool,
    query: String,
) -> Result<Vec<SearchRow>, String> {
    search(&state, temporary, &query).map_err(|error| error.to_string())
}

pub(crate) fn search(
    state: &Conversations,
    temporary: bool,
    query: &str,
) -> Result<Vec<SearchRow>, Error> {
    let phrase = query.trim();
    if phrase.is_empty() {
        return Ok(Vec::new());
    }
    if phrase.len() > 256 || phrase.contains('\0') {
        return Err(Error::InvalidInput);
    }

    let store = state
        .selected(temporary)
        .lock()
        .map_err(|_| Error::Storage)?;
    Ok(store
        .search(phrase, None, MAX_PAGE)?
        .into_iter()
        .map(|row| SearchRow {
            id: row.id.to_string(),
            title: row.title,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use qevu_storage::Store;

    #[test]
    fn returns_only_existing_rows_from_the_selected_store() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("history.db")).unwrap();
        let state = Conversations::new(store, dir.path().to_path_buf()).unwrap();
        let mut expected = Vec::new();
        for (temporary, title) in [(false, "Shared saved"), (true, "Shared temporary")] {
            let id = state
                .selected(temporary)
                .lock()
                .unwrap()
                .create_conversation(title)
                .unwrap();
            expected.push((temporary, id, title));
        }
        for (temporary, id, title) in expected {
            let rows = search(&state, temporary, " shared ").unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].id, id.to_string());
            assert_eq!(rows[0].title, title);
        }
    }
}

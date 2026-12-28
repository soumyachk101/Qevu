//! [INPUT]: Typed desktop controls and optional legacy browser values.
//! [OUTPUT]: Return committed preferences or a content-free storage error.
//! [POS]: Settings always uses the durable store, independent of the current chat scope.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::conversations::Conversations;
use qevu_core::SettingsPreferences;
use tauri::State;

#[tauri::command(async)]
pub(crate) fn preferences_get(
    state: State<'_, Conversations>,
    legacy: Option<SettingsPreferences>,
) -> Result<SettingsPreferences, String> {
    state
        .store(false)
        .and_then(|mut store| store.load_preferences(legacy))
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub(crate) fn preferences_set(
    state: State<'_, Conversations>,
    preferences: SettingsPreferences,
) -> Result<SettingsPreferences, String> {
    state
        .store(false)
        .and_then(|mut store| store.set_preferences(preferences))
        .map_err(|e| e.to_string())?;
    Ok(preferences)
}

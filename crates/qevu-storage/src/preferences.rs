//! [INPUT]: The durable settings table created by migration 001.
//! [OUTPUT]: Versioned desktop preferences and an independent catalog selection.
//! [POS]: Each write changes one row. Saving the theme cannot replace a concurrent model switch.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::{Error, Result, Store};
use qevu_core::SettingsPreferences;
use rusqlite::OptionalExtension;

const DESKTOP: &str = "desktop_preferences_v1";
const MODEL: &str = "selected_model_v1";

impl Store {
    fn setting(&self, key: &str) -> Result<Option<String>> {
        if self.temporary {
            return Err(Error::InvalidInput);
        }
        Ok(self
            .db
            .query_row("SELECT value FROM settings WHERE key=?1", [key], |row| {
                row.get(0)
            })
            .optional()?)
    }

    fn write_setting(&mut self, key: &str, value: &str) -> Result<()> {
        if self.temporary {
            return Err(Error::InvalidInput);
        }
        self.db.execute(
            "INSERT INTO settings(key,value) VALUES(?1,?2)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [key, value],
        )?;
        Ok(())
    }

    pub fn desktop_preferences(&self) -> Result<Option<SettingsPreferences>> {
        self.setting(DESKTOP)?
            .map(|value| serde_json::from_str(&value).map_err(|_| Error::InvalidInput))
            .transpose()
    }

    /// Only import renderer preferences on first use, under the caller's store lock.
    pub fn load_preferences(
        &mut self,
        legacy: Option<SettingsPreferences>,
    ) -> Result<SettingsPreferences> {
        if let Some(saved) = self.desktop_preferences()? {
            return Ok(saved);
        }
        if let Some(initial) = legacy {
            self.set_preferences(initial)?;
            return Ok(initial);
        }
        Ok(SettingsPreferences::default())
    }

    pub fn set_preferences(&mut self, preferences: SettingsPreferences) -> Result<()> {
        let value = serde_json::to_string(&preferences).map_err(|_| Error::InvalidInput)?;
        self.write_setting(DESKTOP, &value)
    }

    pub fn selected_model(&self) -> Result<Option<String>> {
        self.setting(MODEL)
    }

    /// The host resolves the ID against the embedded catalog before committing a switch.
    pub fn set_selected_model(&mut self, id: &str) -> Result<()> {
        crate::types::validate_text(id, 256)?;
        self.write_setting(MODEL, id)
    }

    pub fn clear_selected_model(&mut self, id: &str) -> Result<()> {
        if self.temporary {
            return Err(Error::InvalidInput);
        }
        self.db.execute(
            "DELETE FROM settings WHERE key=?1 AND value=?2",
            [MODEL, id],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use qevu_core::Appearance;

    #[test]
    fn imports_once_and_preserves_selection_across_reopens() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("preferences.sqlite3");
        let mut db = Store::open(&path).unwrap();
        assert_eq!(
            db.load_preferences(None).unwrap(),
            SettingsPreferences::default()
        );
        let legacy = SettingsPreferences {
            appearance: Appearance::Dark,
            auto_check_updates: false,
        };
        assert_eq!(db.load_preferences(Some(legacy)).unwrap(), legacy);
        db.set_selected_model("owner/model").unwrap();
        let updated = SettingsPreferences {
            appearance: Appearance::Light,
            ..legacy
        };
        db.set_preferences(updated).unwrap();
        drop(db);

        let mut db = Store::open(&path).unwrap();
        assert_eq!(db.load_preferences(Some(legacy)).unwrap(), updated);
        db.clear_selected_model("owner/other").unwrap();
        assert_eq!(db.selected_model().unwrap().as_deref(), Some("owner/model"));
        db.clear_selected_model("owner/model").unwrap();
        assert_eq!(db.selected_model().unwrap(), None);
        assert_eq!(db.desktop_preferences().unwrap(), Some(updated));
    }

    #[test]
    fn rejected_switch_keeps_the_previous_durable_selection() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("models.sqlite3");
        let mut db = Store::open(&path).unwrap();
        db.set_selected_model("owner/previous").unwrap();
        db.connection_mut()
            .execute_batch("PRAGMA query_only=ON;")
            .unwrap();
        assert_eq!(db.set_selected_model("owner/new"), Err(Error::Storage));
        drop(db);
        let db = Store::open(&path).unwrap();
        assert_eq!(
            db.selected_model().unwrap().as_deref(),
            Some("owner/previous")
        );
    }

    #[test]
    fn corrupt_settings_are_not_silently_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Store::open(&dir.path().join("prefs.sqlite3")).unwrap();
        db.write_setting(DESKTOP, "bad").unwrap();
        assert_eq!(
            db.load_preferences(Some(SettingsPreferences::default())),
            Err(Error::InvalidInput)
        );
        assert_eq!(db.setting(DESKTOP).unwrap().as_deref(), Some("bad"));
        assert_eq!(
            Store::temporary().unwrap().desktop_preferences(),
            Err(Error::InvalidInput)
        );
    }
}

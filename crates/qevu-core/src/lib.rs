// [INPUT]: Package metadata and the renderer's two desktop preference controls.
// [OUTPUT]: AppInfo and strict SettingsPreferences shared by IPC and SQLite.
// [POS]: Shared IPC contract independent of the windowing runtime.
// [PROTOCOL]: Update this header on change, then check AGENTS.md

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Appearance {
    System,
    Light,
    Dark,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsPreferences {
    pub appearance: Appearance,
    pub auto_check_updates: bool,
}

impl Default for SettingsPreferences {
    fn default() -> Self {
        Self {
            appearance: Appearance::System,
            auto_check_updates: false,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    product_name: String,
    version: String,
    platform: &'static str,
    arch: &'static str,
}

impl AppInfo {
    pub fn new(product_name: String, version: String) -> Self {
        Self {
            product_name,
            version,
            platform: std::env::consts::OS,
            arch: std::env::consts::ARCH,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn preferences_match_the_renderer_and_do_not_grant_model_selection() {
        let mut value = json!({"appearance": "system", "autoCheckUpdates": false});
        assert_eq!(
            serde_json::to_value(SettingsPreferences::default()).unwrap(),
            value
        );
        value["modelId"] = json!("other");
        assert!(serde_json::from_value::<SettingsPreferences>(value).is_err());
        assert!(serde_json::from_value::<SettingsPreferences>(
            json!({"appearance": "custom", "autoCheckUpdates": false})
        )
        .is_err());
    }

    #[test]
    fn serializes_the_renderer_contract() {
        let info = AppInfo::new("Qevu".to_owned(), "1.2.3".to_owned());
        assert_eq!(
            serde_json::to_value(info).unwrap(),
            json!({
                "productName": "Qevu", "version": "1.2.3",
                "platform": std::env::consts::OS, "arch": std::env::consts::ARCH,
            })
        );
    }
}

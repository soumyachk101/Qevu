// [INPUT]: The desktop host supplies the package name and version.
// [OUTPUT]: AppInfo serializes the desktop metadata returned by app_info.
// [POS]: Shared IPC contract independent of the windowing runtime.
// [PROTOCOL]: Update this header on change, then check AGENTS.md

use serde::Serialize;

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

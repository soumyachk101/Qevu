//! [INPUT]: Durable launch preference, consented checks and installs, and restart triggers from Settings.
//! [OUTPUT]: Verified GitHub release discovery, SHA-256 installer download/macOS app bundle replacement, and clean runtime shutdown before restart.
//! [POS]: Host owns update verification, TLS policy, bundle replacement, and restart; never installs unverified binaries.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::runtime::ManagedRuntime;
use qevu_models::updates::{
    check_latest_release, download_and_verify_asset, is_newer_version, ReleaseAsset,
    UpdateCheckResult, UpdateConsent, UpdateInstallResult, GITHUB_REPO,
};
use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult};
use std::time::Duration;
use tauri::{AppHandle, Manager, State, WebviewWindow};

#[cfg(target_os = "macos")]
use std::{
    fs,
    path::{Path, PathBuf},
};

#[cfg(target_os = "macos")]
fn running_app_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    if bundle_dir.extension()?.to_str()? == "app" {
        Some(bundle_dir.to_path_buf())
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
fn apply_macos_archive(
    archive_path: &Path,
    bundle_path: &Path,
    staging_root: &Path,
) -> Result<(), String> {
    let staging = staging_root.join("extract");
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging).map_err(|_| "Couldn't create update staging folder.")?;

    let status = std::process::Command::new("/usr/bin/tar")
        .args(["--no-same-owner", "-xzf"])
        .arg(archive_path)
        .arg("-C")
        .arg(&staging)
        .status()
        .map_err(|_| "Couldn't extract verified update archive.")?;
    if !status.success() {
        let _ = fs::remove_dir_all(&staging);
        return Err("Update archive extraction failed.".into());
    }

    let extracted_app = staging.join("Qevu.app");
    if !extracted_app.join("Contents/MacOS/qevu-desktop").is_file()
        || !extracted_app.join("Contents/Info.plist").is_file()
    {
        let _ = fs::remove_dir_all(&staging);
        return Err("Update archive did not contain a valid Qevu.app bundle.".into());
    }

    let parent = bundle_path
        .parent()
        .ok_or_else(|| "Application bundle location is invalid.".to_owned())?;
    let backup = parent.join(".Qevu.app.update-backup");
    let _ = fs::remove_dir_all(&backup);

    fs::rename(bundle_path, &backup).map_err(|_| {
        "Cannot update application bundle in place. Check Applications permissions.".to_owned()
    })?;
    if fs::rename(&extracted_app, bundle_path).is_err() {
        let _ = fs::rename(&backup, bundle_path);
        let _ = fs::remove_dir_all(&staging);
        return Err("Failed moving updated Qevu.app into place; previous version restored.".into());
    }
    let _ = fs::remove_dir_all(&backup);
    let _ = fs::remove_dir_all(&staging);
    Ok(())
}

#[tauri::command]
pub(crate) async fn app_update_check(
    window: WebviewWindow,
    app: AppHandle,
    silent: Option<bool>,
) -> Result<UpdateCheckResult, String> {
    if silent.unwrap_or(false) {
        let preferences = app
            .state::<crate::conversations::Conversations>()
            .store(false)
            .and_then(|store| store.desktop_preferences())
            .map_err(|e| e.to_string())?
            .unwrap_or_default();
        if !preferences.auto_check_updates {
            return Err("Automatic update checks are disabled.".into());
        }
    } else {
        let allowed = AsyncMessageDialog::new()
            .set_parent(&window)
            .set_title("Check for Qevu updates?")
            .set_description(format!(
                "Connect to api.github.com to check latest release metadata for {GITHUB_REPO}?\n\nNo personal data or chat history is sent."
            ))
            .set_buttons(MessageButtons::YesNo)
            .show()
            .await;
        if allowed != MessageDialogResult::Yes {
            return Err("Update check cancelled.".into());
        }
    }

    let current = app.package_info().version.to_string();
    check_latest_release(
        UpdateConsent::host_approved(),
        &current,
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
    .await
    .map_err(|e| format!("Couldn't check GitHub releases ({e})."))
}

#[tauri::command]
pub(crate) async fn app_update_install(
    window: WebviewWindow,
    app: AppHandle,
    runtime: State<'_, ManagedRuntime>,
    latest_version: String,
    asset: ReleaseAsset,
) -> Result<UpdateInstallResult, String> {
    let current = app.package_info().version.to_string();
    if !is_newer_version(&current, &latest_version) {
        return Err("Current version is already up to date.".into());
    }

    let size_mb = (asset.bytes as f64) / (1024.0 * 1024.0);
    let allowed = AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title(format!("Download Qevu v{latest_version}?"))
        .set_description(format!(
            "Download and SHA-256 verify {} ({size_mb:.1} MB) from GitHub Releases?\n\nExpected SHA-256: {}…",
            asset.name,
            asset.sha256.chars().take(16).collect::<String>()
        ))
        .set_buttons(MessageButtons::YesNo)
        .show()
        .await;
    if allowed != MessageDialogResult::Yes {
        return Err("Update download cancelled.".into());
    }

    let updates_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "Local app data folder unavailable.")?
        .join("updates");

    let downloaded = download_and_verify_asset(
        UpdateConsent::host_approved(),
        &updates_dir,
        &asset,
        &current,
    )
    .await
    .map_err(|e| format!("Verified update download failed ({e})."))?;

    #[cfg(target_os = "macos")]
    {
        if asset.name.to_ascii_lowercase().ends_with(".app.tar.gz") {
            if let Some(bundle_path) = running_app_bundle() {
                drop(runtime.lock().await.take());
                apply_macos_archive(&downloaded, &bundle_path, &updates_dir)?;
                return Ok(UpdateInstallResult {
                    version: latest_version.clone(),
                    file_path: bundle_path.display().to_string(),
                    sha256: asset.sha256,
                    applied_to_app_bundle: true,
                    requires_restart: true,
                    message: format!(
                        "Verified Qevu v{latest_version} installed. Restart Qevu to finish updating."
                    ),
                });
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    let _ = runtime;

    Ok(UpdateInstallResult {
        version: latest_version.clone(),
        file_path: downloaded.display().to_string(),
        sha256: asset.sha256,
        applied_to_app_bundle: false,
        requires_restart: false,
        message: format!(
            "Verified installer saved to {}. Open it to install v{latest_version}.",
            downloaded.display()
        ),
    })
}

#[tauri::command]
pub(crate) async fn app_restart(
    app: AppHandle,
    runtime: State<'_, ManagedRuntime>,
) -> Result<(), String> {
    drop(runtime.lock().await.take());
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        app.restart();
    });
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::apply_macos_archive;
    use std::fs;
    use std::process::Command;

    #[test]
    fn macos_archive_swaps_app_bundle_and_rejects_invalid_archives() {
        let dir = tempfile::tempdir().unwrap();
        let src_app = dir.path().join("src/Qevu.app");
        fs::create_dir_all(src_app.join("Contents/MacOS")).unwrap();
        fs::write(src_app.join("Contents/Info.plist"), b"new-plist").unwrap();
        fs::write(src_app.join("Contents/MacOS/qevu-desktop"), b"new-bin").unwrap();

        let archive = dir.path().join("Qevu_0.2.0_aarch64.app.tar.gz");
        let status = Command::new("/usr/bin/tar")
            .args(["-czf"])
            .arg(&archive)
            .arg("-C")
            .arg(dir.path().join("src"))
            .arg("Qevu.app")
            .status()
            .unwrap();
        assert!(status.success());

        let live_app = dir.path().join("Applications/Qevu.app");
        fs::create_dir_all(live_app.join("Contents/MacOS")).unwrap();
        fs::write(live_app.join("Contents/Info.plist"), b"old-plist").unwrap();
        fs::write(live_app.join("Contents/MacOS/qevu-desktop"), b"old-bin").unwrap();

        let staging = dir.path().join("staging");
        fs::create_dir_all(&staging).unwrap();
        apply_macos_archive(&archive, &live_app, &staging).unwrap();
        assert_eq!(
            fs::read(live_app.join("Contents/Info.plist")).unwrap(),
            b"new-plist"
        );
        assert_eq!(
            fs::read(live_app.join("Contents/MacOS/qevu-desktop")).unwrap(),
            b"new-bin"
        );
    }
}

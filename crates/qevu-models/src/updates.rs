//! [INPUT]: Host-approved UpdateConsent, pinned GitHub release repository, and local updates staging directory.
//! [OUTPUT]: Verified release metadata, SHA-256-checked installer/bundle downloads, and strict GitHub host enforcement.
//! [POS]: Opt-in self-update verification module inside qevu-models. Never executes unverified binaries or contacts external hosts without consent.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use super::{Error, Result};
use reqwest::header::{self, HeaderMap, HeaderName};
use reqwest::{Client, Response, StatusCode, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const GITHUB_REPO: &str = "soumyachk101/Qevu";
const LATEST_RELEASE_API: &str = "https://api.github.com/repos/soumyachk101/Qevu/releases/latest";
const MAX_API_BYTES: usize = 512 * 1024;
const MAX_CHECKSUMS_BYTES: usize = 128 * 1024;
const MAX_INSTALLER_BYTES: u64 = 512 * 1024 * 1024;
const MAX_NOTES_CHARS: usize = 1200;

/// Host-constructed proof that the user explicitly confirmed contacting GitHub for updates.
pub struct UpdateConsent(());

impl UpdateConsent {
    pub fn host_approved() -> Self {
        Self(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAsset {
    pub name: String,
    pub url: String,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub tag: String,
    pub title: String,
    pub published_at: String,
    pub notes: String,
    pub release_url: String,
    pub update_available: bool,
    pub asset: Option<ReleaseAsset>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallResult {
    pub version: String,
    pub file_path: String,
    pub sha256: String,
    pub applied_to_app_bundle: bool,
    pub requires_restart: bool,
    pub message: String,
}

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    published_at: Option<String>,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
    size: u64,
    digest: Option<String>,
}

pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let mut parts = trimmed.split('.');
    let major = parts.next()?;
    let minor = parts.next()?;
    let patch = parts.next()?;
    if parts.next().is_some()
        || [major, minor, patch]
            .iter()
            .any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    Some((
        major.parse().ok()?,
        minor.parse().ok()?,
        patch.parse().ok()?,
    ))
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

pub fn validate_github_url(raw: &str) -> Result<Url> {
    let url = Url::parse(raw).map_err(|_| Error::DestinationDenied)?;
    if url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && matches!(
            url.host_str(),
            Some(
                "api.github.com"
                    | "github.com"
                    | "objects.githubusercontent.com"
                    | "release-assets.githubusercontent.com"
            )
        )
    {
        Ok(url)
    } else {
        Err(Error::DestinationDenied)
    }
}

pub fn safe_asset_filename(name: &str) -> Option<&str> {
    if !name.is_empty()
        && name.len() <= 128
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    {
        Some(name)
    } else {
        None
    }
}

pub fn normalize_sha256(raw: &str) -> Option<String> {
    let cleaned = raw.trim().strip_prefix("sha256:").unwrap_or(raw.trim());
    if cleaned.len() == 64 && cleaned.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(cleaned.to_ascii_lowercase())
    } else {
        None
    }
}

pub fn parse_checksums_manifest(body: &str, target_filename: &str) -> Option<String> {
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let digest_part = parts.next()?;
        let file_part = parts.next()?.trim_start_matches('*');
        let base_name = file_part.rsplit(['/', '\\']).next().unwrap_or(file_part);
        if base_name == target_filename {
            if let Some(hex) = normalize_sha256(digest_part) {
                return Some(hex);
            }
        }
    }
    None
}

fn sanitize_notes(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch == '\n' || ch == '\r' || ch == '\t' || !ch.is_control() {
            out.push(ch);
            if out.chars().count() >= MAX_NOTES_CHARS {
                out.push('…');
                break;
            }
        }
    }
    out.trim().to_owned()
}

fn is_matching_platform_asset(name: &str, target_os: &str, target_arch: &str) -> Option<u8> {
    let clean = safe_asset_filename(name)?;
    let lower = clean.to_ascii_lowercase();
    match (target_os, target_arch) {
        ("macos", "aarch64") => {
            if lower.contains("aarch64") && lower.ends_with(".app.tar.gz") {
                Some(0)
            } else if lower.contains("aarch64") && lower.ends_with(".dmg") {
                Some(1)
            } else {
                None
            }
        }
        ("windows", "x86_64") => {
            if lower.contains("x64") && lower.ends_with("-setup.exe") {
                Some(0)
            } else if lower.contains("x64") && lower.ends_with(".exe") {
                Some(1)
            } else if lower.contains("x64") && lower.ends_with(".msi") {
                Some(2)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn build_client() -> Result<Client> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .referer(false)
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|_| Error::Network)
}

fn header_value(headers: &HeaderMap, name: HeaderName) -> Result<Option<&str>> {
    let all = headers.get_all(name);
    let mut values = all.iter();
    let first = values.next();
    if values.next().is_some() {
        return Err(Error::InvalidResponse);
    }
    first
        .map(|h| h.to_str().map_err(|_| Error::InvalidResponse))
        .transpose()
}

async fn fetch_github(
    client: &Client,
    mut url: Url,
    accept: &str,
    user_agent: &str,
) -> Result<Response> {
    for _ in 0..=5 {
        validate_github_url(url.as_str())?;
        let res = client
            .get(url.clone())
            .header(header::USER_AGENT, user_agent)
            .header(header::ACCEPT, accept)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    Error::Timeout
                } else {
                    Error::Network
                }
            })?;
        if !matches!(res.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok(res);
        }
        let location =
            header_value(res.headers(), header::LOCATION)?.ok_or(Error::InvalidResponse)?;
        url = url.join(location).map_err(|_| Error::DestinationDenied)?;
    }
    Err(Error::DestinationDenied)
}

async fn read_bounded(mut res: Response, cap: usize) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| {
        if e.is_timeout() {
            Error::Timeout
        } else {
            Error::Network
        }
    })? {
        if out.len().saturating_add(chunk.len()) > cap {
            return Err(Error::SizeMismatch);
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub async fn check_latest_release(
    _consent: UpdateConsent,
    current_version: &str,
    target_os: &str,
    target_arch: &str,
) -> Result<UpdateCheckResult> {
    let client = build_client()?;
    let user_agent = format!("Qevu/{current_version}");
    let url = validate_github_url(LATEST_RELEASE_API)?;
    let res = fetch_github(&client, url, "application/vnd.github+json", &user_agent).await?;

    if res.status() == StatusCode::NOT_FOUND {
        return Ok(UpdateCheckResult {
            current_version: current_version.to_owned(),
            latest_version: current_version.to_owned(),
            tag: String::new(),
            title: "No published GitHub releases yet".to_owned(),
            published_at: String::new(),
            notes: String::new(),
            release_url: format!("https://github.com/{GITHUB_REPO}/releases"),
            update_available: false,
            asset: None,
        });
    }
    if res.status() != StatusCode::OK {
        return Err(Error::InvalidResponse);
    }

    let bytes = read_bounded(res, MAX_API_BYTES).await?;
    let release: GitHubRelease =
        serde_json::from_slice(&bytes).map_err(|_| Error::InvalidResponse)?;
    if release.draft || release.prerelease {
        return Ok(UpdateCheckResult {
            current_version: current_version.to_owned(),
            latest_version: current_version.to_owned(),
            tag: release.tag_name,
            title: "No stable release published yet".to_owned(),
            published_at: String::new(),
            notes: String::new(),
            release_url: format!("https://github.com/{GITHUB_REPO}/releases"),
            update_available: false,
            asset: None,
        });
    }

    let latest_semver = parse_semver(&release.tag_name).ok_or(Error::InvalidResponse)?;
    let latest_version = format!(
        "{}.{}.{}",
        latest_semver.0, latest_semver.1, latest_semver.2
    );
    let update_available = is_newer_version(current_version, &latest_version);
    let release_url = validate_github_url(&release.html_url)
        .map(|u| u.to_string())
        .unwrap_or_else(|_| format!("https://github.com/{GITHUB_REPO}/releases"));

    let mut candidates: Vec<(u8, &GitHubAsset)> = release
        .assets
        .iter()
        .filter_map(|a| {
            is_matching_platform_asset(&a.name, target_os, target_arch).map(|rank| (rank, a))
        })
        .collect();
    candidates.sort_by_key(|(rank, _)| *rank);

    let checksum_asset = release.assets.iter().find(|a| {
        let lower = a.name.to_ascii_lowercase();
        (lower == "sha256sums.txt" || lower == "checksums.txt")
            && a.size <= MAX_CHECKSUMS_BYTES as u64
    });

    let mut checksums_text: Option<String> = None;
    let mut selected_asset: Option<ReleaseAsset> = None;
    for (_, cand) in candidates {
        if cand.size == 0 || cand.size > MAX_INSTALLER_BYTES {
            continue;
        }
        if validate_github_url(&cand.browser_download_url).is_err() {
            continue;
        }
        let mut sha = cand.digest.as_deref().and_then(normalize_sha256);
        if sha.is_none() {
            if checksums_text.is_none() {
                if let Some(cs) = checksum_asset {
                    if let Ok(cs_url) = validate_github_url(&cs.browser_download_url) {
                        if let Ok(cs_res) =
                            fetch_github(&client, cs_url, "application/octet-stream", &user_agent)
                                .await
                        {
                            if cs_res.status() == StatusCode::OK {
                                if let Ok(raw) = read_bounded(cs_res, MAX_CHECKSUMS_BYTES).await {
                                    checksums_text = String::from_utf8(raw).ok();
                                }
                            }
                        }
                    }
                }
            }
            if let Some(ref body) = checksums_text {
                sha = parse_checksums_manifest(body, &cand.name);
            }
        }
        if let Some(verified_sha) = sha {
            selected_asset = Some(ReleaseAsset {
                name: cand.name.clone(),
                url: cand.browser_download_url.clone(),
                bytes: cand.size,
                sha256: verified_sha,
            });
            break;
        }
    }

    Ok(UpdateCheckResult {
        current_version: current_version.to_owned(),
        latest_version,
        tag: release.tag_name.clone(),
        title: release.name.unwrap_or_else(|| release.tag_name.clone()),
        published_at: release.published_at.unwrap_or_default(),
        notes: sanitize_notes(release.body.as_deref().unwrap_or("")),
        release_url,
        update_available,
        asset: selected_asset,
    })
}

pub async fn download_and_verify_asset(
    _consent: UpdateConsent,
    updates_dir: &Path,
    asset: &ReleaseAsset,
    current_version: &str,
) -> Result<PathBuf> {
    let clean_name = safe_asset_filename(&asset.name).ok_or(Error::UnsafePath)?;
    let expected_sha = normalize_sha256(&asset.sha256).ok_or(Error::InvalidManifest)?;
    if asset.bytes == 0 || asset.bytes > MAX_INSTALLER_BYTES {
        return Err(Error::SizeMismatch);
    }
    let url = validate_github_url(&asset.url)?;

    fs::create_dir_all(updates_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(updates_dir, fs::Permissions::from_mode(0o700))?;
    }

    let part_path = updates_dir.join(format!("{clean_name}.part"));
    let final_path = updates_dir.join(clean_name);
    let _ = fs::remove_file(&part_path);

    let client = build_client()?;
    let user_agent = format!("Qevu/{current_version}");
    let mut res = fetch_github(&client, url, "application/octet-stream", &user_agent).await?;
    if res.status() != StatusCode::OK {
        return Err(Error::Network);
    }

    let mut file = open_new_private(&part_path)?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let stream_res: Result<()> = async {
        while let Some(chunk) = res.chunk().await.map_err(|e| {
            if e.is_timeout() {
                Error::Timeout
            } else {
                Error::Network
            }
        })? {
            let next = received.saturating_add(chunk.len() as u64);
            if next > asset.bytes || next > MAX_INSTALLER_BYTES {
                return Err(Error::SizeMismatch);
            }
            file.write_all(&chunk)?;
            hasher.update(&chunk);
            received = next;
        }
        if received != asset.bytes {
            return Err(Error::SizeMismatch);
        }
        file.sync_all()?;
        Ok(())
    }
    .await;

    drop(file);
    if let Err(err) = stream_res {
        let _ = fs::remove_file(&part_path);
        return Err(err);
    }

    let actual_sha = hex::encode(hasher.finalize());
    if actual_sha != expected_sha {
        let _ = fs::remove_file(&part_path);
        return Err(Error::DigestMismatch);
    }

    let _ = fs::remove_file(&final_path);
    fs::rename(&part_path, &final_path)?;
    Ok(final_path)
}

fn open_new_private(path: &Path) -> Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    Ok(opts.open(path)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_parsing_and_comparison() {
        assert_eq!(parse_semver("v0.2.0"), Some((0, 2, 0)));
        assert_eq!(parse_semver("0.1.0"), Some((0, 1, 0)));
        assert_eq!(parse_semver("v0.2.0-beta.1"), None);
        assert!(is_newer_version("0.1.0", "v0.2.0"));
        assert!(is_newer_version("0.2.0", "1.0.0"));
        assert!(!is_newer_version("0.2.0", "0.2.0"));
        assert!(!is_newer_version("0.2.0", "0.1.9"));
    }

    #[test]
    fn github_url_allowlist_blocks_untrusted_destinations() {
        assert!(validate_github_url(LATEST_RELEASE_API).is_ok());
        assert!(validate_github_url(
            "https://github.com/soumyachk101/Qevu/releases/download/v0.2.0/Qevu.dmg"
        )
        .is_ok());
        assert!(validate_github_url("https://objects.githubusercontent.com/some/path").is_ok());
        assert!(validate_github_url("http://api.github.com/repos/a/b").is_err());
        assert!(validate_github_url("https://evil.example.com/payload.dmg").is_err());
        assert!(validate_github_url("https://127.0.0.1/latest").is_err());
        assert!(validate_github_url("https://user:pass@github.com/x").is_err());
    }

    #[test]
    fn checksums_manifest_parser_matches_exact_filename() {
        let digest = "a".repeat(64);
        let body = format!("{digest}  Qevu_0.2.0_aarch64-unsigned.dmg\n");
        assert_eq!(
            parse_checksums_manifest(&body, "Qevu_0.2.0_aarch64-unsigned.dmg"),
            Some(digest)
        );
        assert_eq!(parse_checksums_manifest(&body, "other.dmg"), None);
    }

    #[test]
    fn asset_filename_rejects_traversal() {
        assert!(safe_asset_filename("Qevu_0.2.0_aarch64-unsigned.app.tar.gz").is_some());
        assert!(safe_asset_filename("../evil.dmg").is_none());
        assert!(safe_asset_filename("dir/evil.dmg").is_none());
    }
}

//! [INPUT]: User-selected local paths, .gitignore rules, and explicit deny patterns.
//! [OUTPUT]: Safe file handles, symlink/junction checks, secret/binary filtering, and import previews.
//! [POS]: Enforces path, size, count, ignore, and secret boundaries before parsing or indexing.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::parser::{classify_path, DocumentFormat};
use crate::{Error, Result};
use glob::Pattern;
use regex::Regex;
use serde::Serialize;
use std::collections::HashSet;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

pub const MAX_FILE_BYTES: u64 = 25 * 1024 * 1024;
pub const MAX_FILES_PER_IMPORT: usize = 200;
pub const MAX_EXPANDED_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_CHUNKS_PER_DOCUMENT: usize = 2000;
const MAX_WALK_ENTRIES: usize = 10_000;
const MAX_GITIGNORE_BYTES: u64 = 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SkipReason {
    Gitignore,
    Excluded,
    Symlink,
    Oversized,
    Binary,
    Secret,
    Unsupported,
    FileCountLimit,
    Malformed,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewCandidate {
    pub path: PathBuf,
    pub relative_path: String,
    pub display_name: String,
    pub media_type: String,
    pub bytes: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSkipped {
    pub relative_path: String,
    pub display_name: String,
    pub reason: SkipReason,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub included: Vec<PreviewCandidate>,
    pub skipped: Vec<PreviewSkipped>,
    pub total_bytes: u64,
    pub truncated: bool,
}

pub(crate) fn linked(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

#[cfg(windows)]
fn check_windows_name(name: &std::ffi::OsStr) -> Result<()> {
    let name = name.to_string_lossy();
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    let device = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(*prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    });
    if name.ends_with([' ', '.']) || name.contains(':') || device {
        return Err(Error::UnsafePath);
    }
    Ok(())
}

pub fn ensure_safe_path(path: &Path) -> Result<()> {
    let raw = path.to_string_lossy();
    if raw.contains('\0')
        || !path.is_absolute()
        || path.components().any(|c| c == Component::ParentDir)
    {
        return Err(Error::UnsafePath);
    }
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(),
        std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
    {
        return Err(Error::UnsafePath);
    }

    let ancestors: Vec<_> = path.ancestors().collect();
    for (idx, part) in ancestors.iter().rev().enumerate() {
        if !part.has_root() && part.as_os_str().is_empty() {
            continue;
        }
        #[cfg(windows)]
        if let Some(name) = part.file_name() {
            check_windows_name(name)?;
        }
        let meta = match fs::symlink_metadata(part) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(Error::NotFound),
            Err(_) => return Err(Error::UnsafePath),
        };
        if linked(&meta) {
            return Err(Error::UnsafePath);
        }
        let is_leaf = idx + 1 == ancestors.len();
        if !is_leaf && !meta.is_dir() {
            return Err(Error::UnsafePath);
        }
        if is_leaf && !(meta.is_file() || meta.is_dir()) {
            return Err(Error::UnsafePath);
        }
    }
    Ok(())
}

fn open_options() -> OpenOptions {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    opts
}

pub fn open_regular_file(path: &Path) -> Result<(File, u64)> {
    ensure_safe_path(path)?;
    let meta = fs::symlink_metadata(path).map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            Error::NotFound
        } else {
            Error::UnsafePath
        }
    })?;
    if !meta.is_file() || linked(&meta) {
        return Err(Error::UnsafePath);
    }
    let file = open_options().open(path).map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            Error::NotFound
        } else {
            Error::UnsafePath
        }
    })?;
    let opened_meta = file.metadata()?;
    if !opened_meta.is_file() || linked(&opened_meta) {
        return Err(Error::UnsafePath);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened_meta.nlink() != 1 {
            return Err(Error::UnsafePath);
        }
    }
    #[cfg(windows)]
    {
        // On Windows, reparse points are caught by FILE_FLAG_OPEN_REPARSE_POINT + linked(&opened_meta).
    }
    if opened_meta.len() > MAX_FILE_BYTES {
        return Err(Error::OversizedFile);
    }
    Ok((file, opened_meta.len()))
}

pub fn read_bounded_bytes(path: &Path) -> Result<(Vec<u8>, u64)> {
    let (file, len) = open_regular_file(path)?;
    let mut buf = Vec::with_capacity(usize::try_from(len).unwrap_or(0).min(1024 * 1024));
    let mut limited = file.take(MAX_FILE_BYTES + 1);
    limited.read_to_end(&mut buf)?;
    if buf.len() as u64 > MAX_FILE_BYTES {
        return Err(Error::OversizedFile);
    }
    let actual_len = buf.len() as u64;
    Ok((buf, actual_len))
}

pub fn is_secret_path(rel_path: &Path) -> bool {
    for component in rel_path.components() {
        let Component::Normal(os_name) = component else {
            continue;
        };
        let lower = os_name.to_string_lossy().to_ascii_lowercase();
        if lower == ".ssh" || lower == ".aws" || lower == ".gnupg" {
            return true;
        }
    }
    let Some(file_name) = rel_path.file_name() else {
        return false;
    };
    let name = file_name.to_string_lossy().to_ascii_lowercase();
    if name == ".env"
        || name.starts_with(".env.")
        || matches!(
            name.as_str(),
            ".npmrc"
                | ".pypirc"
                | ".netrc"
                | ".git-credentials"
                | ".htpasswd"
                | "credentials.json"
                | "secrets.json"
                | "secrets.yaml"
                | "secrets.yml"
                | "secrets.toml"
                | "kubeconfig"
        )
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || name.starts_with("id_ecdsa")
        || name.starts_with("id_dsa")
        || name.starts_with("service-account") && name.ends_with(".json")
        || name.contains("credentials") && name.ends_with(".json")
    {
        return true;
    }
    matches!(
        rel_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("pem" | "key" | "p12" | "pfx" | "jks" | "keystore" | "kdbx" | "ppk")
    )
}

fn secret_regexes() -> &'static [Regex] {
    static REGEXES: OnceLock<Vec<Regex>> = OnceLock::new();
    REGEXES.get_or_init(|| {
        [
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----",
            r"\bAKIA[0-9A-Z]{16}\b",
            r"\bgh[pousr]_[A-Za-z0-9_]{20,}\b",
            r"\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b",
            r"\bsk-[A-Za-z0-9_-]{24,}\b",
            r"(?i)\b(?:aws_secret_access_key|private_key|api_secret|client_secret|db_password|database_password)\s*[:=]\s*['\x22]?[A-Za-z0-9/+=_-]{12,}['\x22]?",
            r"(?i)\b(?:postgres|postgresql|mysql|mongodb|redis)://[^:\s]+:[^@\s]{6,}@",
        ]
        .into_iter()
        .map(|pat| Regex::new(pat).expect("valid static secret regex"))
        .collect()
    })
}

pub fn contains_secret_content(text: &str) -> bool {
    secret_regexes().iter().any(|re| re.is_match(text))
}

pub fn is_binary_bytes(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    let sample = &bytes[..bytes.len().min(8192)];
    if sample.contains(&0) {
        return true;
    }
    let control = sample
        .iter()
        .filter(|&&b| b < 0x20 && !matches!(b, b'\n' | b'\r' | b'\t' | 0x0c))
        .count();
    if control * 10 > sample.len() {
        return true;
    }
    std::str::from_utf8(bytes).is_err()
}

#[derive(Clone, Debug)]
struct IgnoreRule {
    scope_prefix: String,
    negated: bool,
    dir_only: bool,
    anchored: bool,
    pattern: Pattern,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct IgnoreSet {
    rules: Vec<IgnoreRule>,
}

impl IgnoreSet {
    fn add_gitignore(&mut self, scope_prefix: &str, content: &str) {
        for raw_line in content.lines() {
            let line = raw_line.trim_end_matches('\r');
            let trimmed = line.trim_end_matches(' ');
            if trimmed.is_empty() || (trimmed.starts_with('#') && !trimmed.starts_with("\\#")) {
                continue;
            }
            let (negated, rest) = if let Some(stripped) = trimmed.strip_prefix('!') {
                (true, stripped)
            } else if let Some(stripped) = trimmed.strip_prefix("\\!") {
                (false, stripped)
            } else if let Some(stripped) = trimmed.strip_prefix("\\#") {
                (false, stripped)
            } else {
                (false, trimmed)
            };
            let rest = rest.trim();
            if rest.is_empty() {
                continue;
            }
            let dir_only = rest.ends_with('/');
            let rest = rest.trim_end_matches('/');
            let anchored = rest.starts_with('/') || rest.contains('/');
            let pat_str = rest.trim_start_matches('/');
            if pat_str.is_empty() {
                continue;
            }
            if let Ok(pattern) = Pattern::new(pat_str) {
                self.rules.push(IgnoreRule {
                    scope_prefix: scope_prefix.to_owned(),
                    negated,
                    dir_only,
                    anchored,
                    pattern,
                });
            }
        }
    }

    fn is_ignored(&self, rel_path: &str, is_dir: bool) -> bool {
        let mut ignored = false;
        for rule in &self.rules {
            if rule.dir_only && !is_dir {
                continue;
            }
            let local = if rule.scope_prefix.is_empty() {
                rel_path
            } else if let Some(stripped) = rel_path.strip_prefix(&rule.scope_prefix) {
                stripped.trim_start_matches('/')
            } else {
                continue;
            };
            if local.is_empty() {
                continue;
            }
            let matched = if rule.anchored {
                rule.pattern.matches(local)
                    || local.split('/').any(|_| false)
                    || (!rule.dir_only && is_dir && rule.pattern.matches(local))
            } else {
                let name = local.rsplit('/').next().unwrap_or(local);
                rule.pattern.matches(name) || rule.pattern.matches(local)
            };
            if matched {
                ignored = !rule.negated;
            }
        }
        ignored
    }
}

struct DenyMatcher {
    exact: HashSet<String>,
    patterns: Vec<Pattern>,
}

impl DenyMatcher {
    fn new(denies: &[String]) -> Result<Self> {
        let mut exact = HashSet::new();
        let mut patterns = Vec::new();
        for deny in denies {
            let norm = deny.trim().replace('\\', "/");
            if norm.is_empty() || norm.contains('\0') {
                return Err(Error::InvalidInput);
            }
            let cleaned = norm.trim_start_matches("./").trim_end_matches('/');
            exact.insert(cleaned.to_owned());
            if let Ok(pat) = Pattern::new(cleaned) {
                patterns.push(pat);
            }
        }
        Ok(Self { exact, patterns })
    }

    fn matches(&self, rel_path: &str, abs_path: &Path) -> bool {
        let norm_abs = abs_path.to_string_lossy().replace('\\', "/");
        if self.exact.contains(rel_path) || self.exact.contains(&norm_abs) {
            return true;
        }
        for prefix in &self.exact {
            if rel_path.starts_with(&format!("{prefix}/")) {
                return true;
            }
        }
        let name = rel_path.rsplit('/').next().unwrap_or(rel_path);
        self.patterns
            .iter()
            .any(|p| p.matches(rel_path) || p.matches(name))
    }
}

fn normalize_rel(path: &Path) -> String {
    path.components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

pub fn preview_inputs(inputs: &[PathBuf], explicit_denies: &[String]) -> Result<ImportPreview> {
    if inputs.is_empty() || inputs.len() > MAX_FILES_PER_IMPORT {
        return Err(Error::InvalidInput);
    }
    let denies = DenyMatcher::new(explicit_denies)?;
    let mut included = Vec::new();
    let mut skipped = Vec::new();
    let mut seen_paths = HashSet::new();
    let mut total_bytes = 0u64;
    let mut truncated = false;

    for input in inputs {
        ensure_safe_path(input)?;
        let meta = fs::symlink_metadata(input)?;
        if meta.is_file() {
            let name = input
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| "file".into());
            evaluate_candidate(
                input,
                &name,
                &name,
                &denies,
                &IgnoreSet::default(),
                &mut seen_paths,
                &mut included,
                &mut skipped,
                &mut total_bytes,
                &mut truncated,
            )?;
        } else if meta.is_dir() {
            walk_directory(
                input,
                &denies,
                &mut seen_paths,
                &mut included,
                &mut skipped,
                &mut total_bytes,
                &mut truncated,
            )?;
        } else {
            return Err(Error::UnsafePath);
        }
    }

    Ok(ImportPreview {
        included,
        skipped,
        total_bytes,
        truncated,
    })
}

#[allow(clippy::too_many_arguments)]
fn walk_directory(
    root: &Path,
    denies: &DenyMatcher,
    seen_paths: &mut HashSet<PathBuf>,
    included: &mut Vec<PreviewCandidate>,
    skipped: &mut Vec<PreviewSkipped>,
    total_bytes: &mut u64,
    truncated: &mut bool,
) -> Result<()> {
    let mut stack = vec![(root.to_path_buf(), IgnoreSet::default())];
    let mut visited_entries = 0usize;

    while let Some((dir, mut ignores)) = stack.pop() {
        let rel_dir = dir
            .strip_prefix(root)
            .map(normalize_rel)
            .unwrap_or_default();
        let gitignore_path = dir.join(".gitignore");
        if let Ok(gi_meta) = fs::symlink_metadata(&gitignore_path) {
            if gi_meta.is_file() && !linked(&gi_meta) && gi_meta.len() <= MAX_GITIGNORE_BYTES {
                if let Ok((bytes, _)) = read_bounded_bytes(&gitignore_path) {
                    if let Ok(text) = std::str::from_utf8(&bytes) {
                        ignores.add_gitignore(&rel_dir, text);
                    }
                }
            }
        }

        let mut children: Vec<_> = fs::read_dir(&dir)?
            .filter_map(|res| res.ok())
            .map(|entry| entry.path())
            .collect();
        children.sort();
        // Push directories in reverse so popping processes them in lexical order.
        let mut subdirs = Vec::new();
        for child in children {
            visited_entries += 1;
            if visited_entries > MAX_WALK_ENTRIES {
                *truncated = true;
                return Ok(());
            }
            let name = child
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            if name == ".git" || name == ".gitignore" || name == ".DS_Store" {
                continue;
            }
            let rel_path = child
                .strip_prefix(root)
                .map(normalize_rel)
                .unwrap_or_else(|_| name.clone());
            let meta = match fs::symlink_metadata(&child) {
                Ok(m) => m,
                Err(_) => {
                    skipped.push(PreviewSkipped {
                        relative_path: rel_path,
                        display_name: name,
                        reason: SkipReason::Symlink,
                    });
                    continue;
                }
            };
            if linked(&meta) {
                skipped.push(PreviewSkipped {
                    relative_path: rel_path,
                    display_name: name,
                    reason: SkipReason::Symlink,
                });
                continue;
            }
            if denies.matches(&rel_path, &child) {
                skipped.push(PreviewSkipped {
                    relative_path: rel_path,
                    display_name: name,
                    reason: SkipReason::Excluded,
                });
                continue;
            }
            if ignores.is_ignored(&rel_path, meta.is_dir()) {
                skipped.push(PreviewSkipped {
                    relative_path: rel_path,
                    display_name: name,
                    reason: SkipReason::Gitignore,
                });
                continue;
            }
            if meta.is_dir() {
                if is_secret_path(Path::new(&rel_path)) {
                    skipped.push(PreviewSkipped {
                        relative_path: rel_path,
                        display_name: name,
                        reason: SkipReason::Secret,
                    });
                    continue;
                }
                subdirs.push((child, ignores.clone()));
            } else if meta.is_file() {
                evaluate_candidate(
                    &child,
                    &rel_path,
                    &name,
                    denies,
                    &ignores,
                    seen_paths,
                    included,
                    skipped,
                    total_bytes,
                    truncated,
                )?;
            } else {
                skipped.push(PreviewSkipped {
                    relative_path: rel_path,
                    display_name: name,
                    reason: SkipReason::Unsupported,
                });
            }
        }
        for sub in subdirs.into_iter().rev() {
            stack.push(sub);
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn evaluate_candidate(
    path: &Path,
    rel_path: &str,
    display_name: &str,
    denies: &DenyMatcher,
    ignores: &IgnoreSet,
    seen_paths: &mut HashSet<PathBuf>,
    included: &mut Vec<PreviewCandidate>,
    skipped: &mut Vec<PreviewSkipped>,
    total_bytes: &mut u64,
    truncated: &mut bool,
) -> Result<()> {
    if !seen_paths.insert(path.to_path_buf()) {
        return Ok(());
    }
    if denies.matches(rel_path, path) {
        skipped.push(PreviewSkipped {
            relative_path: rel_path.to_owned(),
            display_name: display_name.to_owned(),
            reason: SkipReason::Excluded,
        });
        return Ok(());
    }
    if ignores.is_ignored(rel_path, false) {
        skipped.push(PreviewSkipped {
            relative_path: rel_path.to_owned(),
            display_name: display_name.to_owned(),
            reason: SkipReason::Gitignore,
        });
        return Ok(());
    }
    if is_secret_path(Path::new(rel_path)) {
        skipped.push(PreviewSkipped {
            relative_path: rel_path.to_owned(),
            display_name: display_name.to_owned(),
            reason: SkipReason::Secret,
        });
        return Ok(());
    }
    let Some(format) = classify_path(path) else {
        skipped.push(PreviewSkipped {
            relative_path: rel_path.to_owned(),
            display_name: display_name.to_owned(),
            reason: SkipReason::Unsupported,
        });
        return Ok(());
    };
    let (bytes, actual_len) = match read_bounded_bytes(path) {
        Ok(res) => res,
        Err(Error::OversizedFile) => {
            skipped.push(PreviewSkipped {
                relative_path: rel_path.to_owned(),
                display_name: display_name.to_owned(),
                reason: SkipReason::Oversized,
            });
            return Ok(());
        }
        Err(Error::UnsafePath) => {
            skipped.push(PreviewSkipped {
                relative_path: rel_path.to_owned(),
                display_name: display_name.to_owned(),
                reason: SkipReason::Symlink,
            });
            return Ok(());
        }
        Err(_) => {
            skipped.push(PreviewSkipped {
                relative_path: rel_path.to_owned(),
                display_name: display_name.to_owned(),
                reason: SkipReason::Malformed,
            });
            return Ok(());
        }
    };

    if matches!(
        format,
        DocumentFormat::Text | DocumentFormat::Markdown | DocumentFormat::Code
    ) {
        if is_binary_bytes(&bytes) {
            skipped.push(PreviewSkipped {
                relative_path: rel_path.to_owned(),
                display_name: display_name.to_owned(),
                reason: SkipReason::Binary,
            });
            return Ok(());
        }
        if let Ok(text) = std::str::from_utf8(&bytes) {
            if contains_secret_content(text) {
                skipped.push(PreviewSkipped {
                    relative_path: rel_path.to_owned(),
                    display_name: display_name.to_owned(),
                    reason: SkipReason::Secret,
                });
                return Ok(());
            }
        }
    }

    if included.len() >= MAX_FILES_PER_IMPORT {
        *truncated = true;
        skipped.push(PreviewSkipped {
            relative_path: rel_path.to_owned(),
            display_name: display_name.to_owned(),
            reason: SkipReason::FileCountLimit,
        });
        return Ok(());
    }

    *total_bytes = total_bytes.saturating_add(actual_len);
    included.push(PreviewCandidate {
        path: path.to_path_buf(),
        relative_path: rel_path.to_owned(),
        display_name: display_name.to_owned(),
        media_type: format.media_type().to_owned(),
        bytes: actual_len,
    });
    Ok(())
}

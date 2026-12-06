//! [INPUT]: Host-picked file paths and read requests with explicit byte bounds.
//! [OUTPUT]: Safe, canonicalized selected-file grants and bounded UTF-8 file contents.
//! [POS]: Filesystem boundary enforcing symlink/reparse rejection and host-only file selection.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::ToolError;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};

pub(crate) const MAX_FILE_READ_BYTES: usize = 24 * 1024;
pub(crate) const MAX_FILE_OFFSET_BYTES: u64 = 10 * 1024 * 1024;
pub(crate) const MAX_SELECTED_FILES: usize = 32;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedFileInfo {
    pub id: String,
    pub display_name: String,
    pub byte_len: u64,
}

#[derive(Clone, Debug)]
struct GrantedEntry {
    info: SelectedFileInfo,
    canonical_path: PathBuf,
}

#[derive(Default)]
pub struct SelectedFileRegistry {
    next_id: u64,
    entries: BTreeMap<String, GrantedEntry>,
}

impl SelectedFileRegistry {
    /// Registers a regular, non-symlink file picked by the native host file dialog.
    /// The renderer and model cannot call this directly with arbitrary paths.
    pub fn register_host_selected(&mut self, path: &Path) -> Result<SelectedFileInfo, ToolError> {
        let canonical_path = verify_safe_regular_file(path)?;
        if let Some(existing) = self
            .entries
            .values()
            .find(|entry| entry.canonical_path == canonical_path)
        {
            return Ok(existing.info.clone());
        }
        if self.entries.len() >= MAX_SELECTED_FILES {
            return Err(ToolError::InvalidArguments(
                "Maximum number of selected files reached".into(),
            ));
        }
        let meta = fs::symlink_metadata(&canonical_path).map_err(|_| ToolError::IoFailed)?;
        let display_name = canonical_path
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .ok_or(ToolError::UnsafePath)?
            .to_owned();
        self.next_id += 1;
        let id = format!("file-{}", self.next_id);
        let info = SelectedFileInfo {
            id: id.clone(),
            display_name,
            byte_len: meta.len(),
        };
        self.entries.insert(
            id,
            GrantedEntry {
                info: info.clone(),
                canonical_path,
            },
        );
        Ok(info)
    }

    pub fn resolve_canonical_path(&self, id_or_path: &str) -> Option<PathBuf> {
        if let Some(entry) = self.entries.get(id_or_path) {
            return Some(entry.canonical_path.clone());
        }
        let candidate = Path::new(id_or_path);
        self.entries
            .values()
            .find(|entry| entry.canonical_path == candidate)
            .map(|entry| entry.canonical_path.clone())
    }

    pub fn contains_canonical(&self, canonical: &Path) -> bool {
        self.entries
            .values()
            .any(|entry| entry.canonical_path == canonical)
    }

    pub fn list(&self) -> Vec<SelectedFileInfo> {
        self.entries
            .values()
            .map(|entry| entry.info.clone())
            .collect()
    }

    pub fn revoke(&mut self, id: &str) -> bool {
        self.entries.remove(id).is_some()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

fn is_linked(meta: &Metadata) -> bool {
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
fn check_windows_name(name: &std::ffi::OsStr) -> Result<(), ToolError> {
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
        return Err(ToolError::UnsafePath);
    }
    Ok(())
}

fn validate_path_structure(path: &Path) -> Result<(), ToolError> {
    let raw = path.to_str().ok_or(ToolError::UnsafePath)?;
    if raw.is_empty() || raw.contains('\0') || !path.is_absolute() {
        return Err(ToolError::UnsafePath);
    }
    if raw.split(['/', '\\']).any(|seg| seg == ".." || seg == ".")
        || path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return Err(ToolError::UnsafePath);
    }
    #[cfg(windows)]
    if !matches!(
        path.components().next(),
        Some(Component::Prefix(p))
            if matches!(p.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_))
    ) {
        return Err(ToolError::UnsafePath);
    }

    let parent = path.parent().ok_or(ToolError::UnsafePath)?;
    let ancestors: Vec<_> = parent.ancestors().filter(|p| p.has_root()).collect();
    for dir in ancestors.into_iter().rev() {
        #[cfg(windows)]
        if let Some(name) = dir.file_name() {
            check_windows_name(name)?;
        }
        let meta = fs::symlink_metadata(dir).map_err(|err| match err.kind() {
            ErrorKind::NotFound => ToolError::FileNotFound,
            _ => ToolError::UnsafePath,
        })?;
        if is_linked(&meta) || !meta.is_dir() {
            return Err(ToolError::UnsafePath);
        }
    }

    #[cfg(windows)]
    check_windows_name(path.file_name().ok_or(ToolError::UnsafePath)?)?;

    let leaf_meta = fs::symlink_metadata(path).map_err(|err| match err.kind() {
        ErrorKind::NotFound => ToolError::FileNotFound,
        _ => ToolError::UnsafePath,
    })?;
    if is_linked(&leaf_meta) || !leaf_meta.is_file() {
        return Err(ToolError::UnsafePath);
    }
    Ok(())
}

pub(crate) fn verify_safe_regular_file(path: &Path) -> Result<PathBuf, ToolError> {
    validate_path_structure(path)?;
    let canonical = fs::canonicalize(path).map_err(|err| match err.kind() {
        ErrorKind::NotFound => ToolError::FileNotFound,
        _ => ToolError::UnsafePath,
    })?;
    validate_path_structure(&canonical)?;
    Ok(canonical)
}

fn open_checked(path: &Path) -> Result<File, ToolError> {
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
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = opts.open(path).map_err(|err| match err.kind() {
        ErrorKind::NotFound => ToolError::FileNotFound,
        _ => ToolError::UnsafePath,
    })?;
    let meta = file.metadata().map_err(|_| ToolError::UnsafePath)?;
    if !meta.is_file() || is_linked(&meta) {
        return Err(ToolError::UnsafePath);
    }
    Ok(file)
}

pub(crate) fn read_bounded(
    expected_canonical: &Path,
    requested_path: &Path,
    offset_bytes: u64,
    max_bytes: usize,
) -> Result<Value, ToolError> {
    let actual_canonical = verify_safe_regular_file(requested_path)?;
    if actual_canonical != expected_canonical {
        return Err(ToolError::PermissionDenied);
    }
    let mut file = open_checked(&actual_canonical)?;
    let total_bytes = file.metadata().map_err(|_| ToolError::IoFailed)?.len();
    let start = offset_bytes.min(total_bytes);
    file.seek(SeekFrom::Start(start))
        .map_err(|_| ToolError::IoFailed)?;

    let limit = max_bytes.clamp(1, MAX_FILE_READ_BYTES);
    let mut buffer = Vec::with_capacity(limit.min(4096));
    (&mut file)
        .take((limit as u64) + 1)
        .read_to_end(&mut buffer)
        .map_err(|_| ToolError::IoFailed)?;

    let hit_eof = buffer.len() <= limit;
    if !hit_eof {
        buffer.truncate(limit);
    }
    if buffer.contains(&0) {
        return Err(ToolError::InvalidFileContent);
    }

    let content = decode_utf8_slice(&buffer, start > 0, !hit_eof)?;
    let bytes_read = content.len() as u64;
    let truncated = start.saturating_add(bytes_read) < total_bytes;
    let display_name = actual_canonical
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");

    Ok(json!({
        "displayName": display_name,
        "offsetBytes": start,
        "bytesRead": bytes_read,
        "totalBytes": total_bytes,
        "truncated": truncated,
        "content": content,
    }))
}

fn decode_utf8_slice(
    bytes: &[u8],
    trim_leading_continuation: bool,
    trim_trailing_incomplete: bool,
) -> Result<String, ToolError> {
    if bytes.is_empty() {
        return Ok(String::new());
    }
    let mut start = 0;
    if trim_leading_continuation {
        while start < bytes.len() && start < 3 && (bytes[start] & 0b1100_0000) == 0b1000_0000 {
            start += 1;
        }
    }
    let mut end = bytes.len();
    if trim_trailing_incomplete && end > start {
        if let Err(err) = std::str::from_utf8(&bytes[start..end]) {
            if err.error_len().is_none() && err.valid_up_to() + 3 >= end - start {
                end = start + err.valid_up_to();
            }
        }
    }
    let text =
        std::str::from_utf8(&bytes[start..end]).map_err(|_| ToolError::InvalidFileContent)?;
    Ok(text.to_owned())
}

//! [INPUT]: Trusted app-data directory and manifest-derived leaf names.
//! [OUTPUT]: Checked file handles, artifact locks, disk estimates and rename.
//! [POS]: Filesystem boundary shared by import, download and runtime leases.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::{Error, Result};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};

fn linked(meta: &Metadata) -> bool {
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

fn has_parent_segment(path: &Path) -> bool {
    path.as_os_str()
        .to_string_lossy()
        .split(['/', '\\'])
        .any(|seg| seg == "..")
        || path.components().any(|c| c == Component::ParentDir)
}

fn directories(path: &Path, create: bool) -> Result<()> {
    if !path.is_absolute() || has_parent_segment(path) {
        return Err(Error::UnsafePath);
    }
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(),
        std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
    {
        return Err(Error::UnsafePath);
    }
    let ancestors: Vec<_> = path.ancestors().filter(|p| p.has_root()).collect();
    for dir in ancestors.into_iter().rev() {
        #[cfg(windows)]
        if let Some(name) = dir.file_name() {
            check_windows_name(name)?;
        }
        let meta = match fs::symlink_metadata(dir) {
            Err(e) if create && e.kind() == ErrorKind::NotFound => {
                let builder = fs::DirBuilder::new();
                #[cfg(unix)]
                let builder = {
                    use std::os::unix::fs::DirBuilderExt;
                    let mut builder = builder;
                    builder.mode(0o700);
                    builder
                };
                match builder.create(dir) {
                    Ok(()) => (),
                    Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
                    Err(e) => return Err(e.into()),
                }
                fs::symlink_metadata(dir)?
            }
            result => result?,
        };
        if linked(&meta) || !meta.is_dir() {
            return Err(Error::UnsafePath);
        }
    }
    Ok(())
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
    if name.ends_with([' ', '.'])
        || name.contains(':')
        || name.contains('/')
        || name.contains('\\')
        || device
    {
        return Err(Error::UnsafePath);
    }
    Ok(())
}

fn leaf(path: &Path) -> Result<Option<Metadata>> {
    if has_parent_segment(path) {
        return Err(Error::UnsafePath);
    }
    #[cfg(windows)]
    check_windows_name(path.file_name().ok_or(Error::UnsafePath)?)?;
    directories(path.parent().ok_or(Error::UnsafePath)?, false)?;
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() && !linked(&m) => Ok(Some(m)),
        Ok(_) => Err(Error::UnsafePath),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn options() -> OpenOptions {
    let mut opts = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    opts
}

fn checked(file: File) -> Result<File> {
    let meta = file.metadata()?;
    if !meta.is_file() || linked(&meta) {
        return Err(Error::UnsafePath);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(Error::UnsafePath);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // The file owns this handle for the call. Success initializes the output.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
            return Err(io::Error::last_os_error().into());
        }
        if unsafe { info.assume_init() }.nNumberOfLinks != 1 {
            return Err(Error::UnsafePath);
        }
    }
    Ok(file)
}

pub(super) fn read(path: &Path) -> Result<Option<File>> {
    if leaf(path)?.is_none() {
        return Ok(None);
    }
    Ok(Some(checked(options().read(true).open(path)?)?))
}

pub(super) fn new_file(path: &Path) -> Result<File> {
    leaf(path)?;
    checked(
        options()
            .read(true)
            .write(true)
            .create_new(true)
            .open(path)?,
    )
}

pub(super) fn append(path: &Path) -> Result<File> {
    leaf(path)?.ok_or(Error::Missing)?;
    checked(options().append(true).open(path)?)
}

pub(super) fn remove(path: &Path) -> Result<()> {
    if read(path)?.is_some() {
        fs::remove_file(path)?;
    }
    Ok(())
}

pub(super) fn promote(from: &Path, to: &Path) -> Result<()> {
    read(from)?.ok_or(Error::Missing)?;
    read(to)?;
    fs::rename(from, to)?;
    #[cfg(unix)]
    File::open(to.parent().ok_or(Error::UnsafePath)?)?.sync_all()?;
    Ok(())
}

pub(super) fn root(app_data: &Path) -> Result<PathBuf> {
    directories(app_data, true)?;
    let dir = app_data.join("models");
    directories(&dir, true)?;
    Ok(dir)
}

pub(super) fn lock(path: &Path, shared: bool) -> Result<File> {
    leaf(path)?;
    let lock = checked(options().read(true).write(true).create(true).open(path)?)?;
    let acquired = if shared {
        lock.try_lock_shared()
    } else {
        lock.try_lock()
    };
    acquired.map_err(|err| match err {
        std::fs::TryLockError::WouldBlock => Error::Busy,
        std::fs::TryLockError::Error(e) => e.into(),
    })?;
    Ok(lock)
}

pub(super) fn space(dir: &Path, needed: u64) -> Result<()> {
    directories(dir, false)?;
    require_space(fs2::available_space(dir)?, needed)
}

pub(super) fn require_space(available: u64, needed: u64) -> Result<()> {
    if available < needed {
        return Err(Error::NoSpace);
    }
    Ok(())
}

impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        match e.kind() {
            ErrorKind::StorageFull | ErrorKind::QuotaExceeded => Self::NoSpace,
            ErrorKind::NotFound => Self::Missing,
            _ => Self::Storage,
        }
    }
}

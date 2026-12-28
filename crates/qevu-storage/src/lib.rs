//! [INPUT]: The native caller supplies a private app-data file or selects temporary storage.
//! [OUTPUT]: Store provides history, desktop preferences, model selection, approved facts and summaries.
//! [POS]: Connection setup, migration and recovery precede access to history or runs.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

mod backup;
mod branches;
mod export;
mod history;
mod memory;
mod preferences;
mod runs;
mod types;

pub use backup::{stage_and_restore_backup, BackupManifest, KdfParameters, BACKUP_FORMAT_VERSION};
pub use export::{EXPORT_VERSION, PLAINTEXT_EXPORT_WARNING};
pub use history::{CompletedTurn, HistoryCursor, RecentTurns};
pub use memory::{
    detect_contradictions, strip_hidden_reasoning, MemoryContradiction, MemoryFact, StoredSummary,
};
pub use types::*;
pub use uuid::Uuid;

use rusqlite::config::DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE;
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use std::ffi::OsString;
use std::fs::{self, Metadata};
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

const BASE: &str = include_str!("../migrations/001-conversations.sql");
const SEARCH: &str = include_str!("../migrations/002-search.sql");
const MEMORY: &str = include_str!("../migrations/003-memory.sql");
const RETRIEVAL: &str = include_str!("../migrations/004-projects-retrieval.sql");

fn is_link_or_reparse(meta: &Metadata) -> bool {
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

fn validate_existing_file(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.is_file() || is_link_or_reparse(&meta) {
                return Err(Error::InvalidInput);
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if meta.nlink() != 1 {
                    return Err(Error::InvalidInput);
                }
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                use std::os::windows::io::AsRawHandle;
                use windows_sys::Win32::Storage::FileSystem::{
                    GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
                    FILE_FLAG_OPEN_REPARSE_POINT,
                };
                let file = fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(path)
                    .map_err(|_| Error::Storage)?;
                let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
                // File owns the handle; GetFileInformationByHandle initializes info on non-zero return.
                if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) }
                    == 0
                {
                    return Err(Error::Storage);
                }
                if unsafe { info.assume_init() }.nNumberOfLinks != 1 {
                    return Err(Error::InvalidInput);
                }
            }
            Ok(())
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(_) => Err(Error::Storage),
    }
}

fn sidecar_path(path: &Path, suffix: &str) -> PathBuf {
    let mut os = OsString::from(path.as_os_str());
    os.push(suffix);
    PathBuf::from(os)
}

fn has_parent_segment(path: &Path) -> bool {
    path.as_os_str()
        .to_string_lossy()
        .split(['/', '\\'])
        .any(|seg| seg == "..")
        || path.components().any(|c| c == Component::ParentDir)
}

fn validate_store_path(path: &Path) -> Result<()> {
    if !path.is_absolute() || path.file_name().is_none() || has_parent_segment(path) {
        return Err(Error::InvalidInput);
    }
    let parent = path.parent().ok_or(Error::InvalidInput)?;
    let parent_meta = fs::symlink_metadata(parent).map_err(|e| match e.kind() {
        ErrorKind::NotFound => Error::InvalidInput,
        _ => Error::Storage,
    })?;
    if !parent_meta.is_dir() || is_link_or_reparse(&parent_meta) {
        return Err(Error::InvalidInput);
    }
    validate_existing_file(path)?;
    validate_existing_file(&sidecar_path(path, "-wal"))?;
    validate_existing_file(&sidecar_path(path, "-shm"))?;
    Ok(())
}

pub struct Store {
    db: Connection,
    temporary: bool,
}

impl Store {
    /// The host owns directory creation, access permissions and path selection.
    pub fn open(path: &Path) -> Result<Self> {
        validate_store_path(path)?;
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE;
        Self::initialize(Connection::open_with_flags(path, flags)?, false)
    }

    pub fn temporary() -> Result<Self> {
        Self::initialize(Connection::open_in_memory()?, true)
    }

    fn initialize(mut db: Connection, temporary: bool) -> Result<Self> {
        // Rejecting a newer WAL must not checkpoint it into the main database.
        db.set_db_config(SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
        db.execute_batch("PRAGMA locking_mode=EXCLUSIVE;")?;
        db.busy_timeout(Duration::from_millis(250))?;
        db.execute_batch(
            "PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;",
        )?;
        // Exclusive locking mode retains the database lock across transaction commits.
        // Acquire it before inspecting the version or reconciling abandoned runs.
        let tx = db.transaction_with_behavior(TransactionBehavior::Exclusive)?;
        let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if !(0..=4).contains(&version) {
            return Err(Error::UnsupportedSchema);
        }
        if version == 0 {
            let occupied: bool =
                tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema)", [], |row| {
                    row.get(0)
                })?;
            if occupied {
                return Err(Error::UnsupportedSchema);
            }
            tx.execute_batch(BASE)?;
        } else {
            let ledger: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table'
                 AND name='schema_migrations')",
                [],
                |row| row.get(0),
            )?;
            if !ledger {
                return Err(Error::UnsupportedSchema);
            }
            let recorded: i64 =
                tx.query_row("SELECT max(version) FROM schema_migrations", [], |row| {
                    row.get(0)
                })?;
            if version != recorded {
                return Err(Error::UnsupportedSchema);
            }
        }
        if !temporary && version < 2 {
            tx.execute_batch(SEARCH)?;
        }
        if !temporary && version < 3 {
            tx.execute_batch(MEMORY)?;
        }
        if !temporary && version < 4 {
            tx.execute_batch(RETRIEVAL)?;
        }
        tx.commit()?;
        let (pragma, expected) = if temporary {
            ("PRAGMA journal_mode=MEMORY", "memory")
        } else {
            ("PRAGMA journal_mode=WAL", "wal")
        };
        let mode: String = db.query_row(pragma, [], |row| row.get(0))?;
        if mode != expected {
            return Err(Error::Storage);
        }
        db.execute(
            "UPDATE runs SET state='interrupted', finished_at=max(started_at,?1)
             WHERE state='running'",
            [now_ms()?],
        )?;
        db.set_db_config(SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, false)?;
        Ok(Self { db, temporary })
    }

    pub fn is_temporary(&self) -> bool {
        self.temporary
    }

    pub fn connection(&self) -> &Connection {
        &self.db
    }

    pub fn connection_mut(&mut self) -> &mut Connection {
        &mut self.db
    }
}

#[cfg(test)]
mod crash_fixture;

#[cfg(test)]
mod unit_tests {
    use super::*;

    #[test]
    fn store_enables_secure_delete_pragma() {
        let store = Store::temporary().unwrap();
        let secure_delete: i64 = store
            .db
            .query_row("PRAGMA secure_delete", [], |row| row.get(0))
            .unwrap();
        assert_eq!(secure_delete, 1);
    }
}

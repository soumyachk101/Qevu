//! [INPUT]: The native caller supplies a private app-data file or selects temporary storage.
//! [OUTPUT]: Store owns a conversation database and returns typed history pages and recent turns.
//! [POS]: Connection setup, migration and recovery precede access to history or runs.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

mod history;
mod runs;
mod types;

pub use history::{HistoryCursor, RecentTurns};
pub use types::*;
pub use uuid::Uuid;

use rusqlite::config::DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE;
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use std::{path::Path, time::Duration};

const BASE: &str = include_str!("../migrations/001-conversations.sql");
const SEARCH: &str = include_str!("../migrations/002-search.sql");

pub struct Store {
    db: Connection,
    temporary: bool,
}

impl Store {
    /// The host owns directory creation, access permissions and path selection.
    pub fn open(path: &Path) -> Result<Self> {
        if !path.is_absolute() || path.file_name().is_none() {
            return Err(Error::InvalidInput);
        }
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
            "PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;",
        )?;
        // Exclusive locking mode retains the database lock across transaction commits.
        // Acquire it before inspecting the version or reconciling abandoned runs.
        let tx = db.transaction_with_behavior(TransactionBehavior::Exclusive)?;
        let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if !(0..=2).contains(&version) {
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
}

#[cfg(test)]
mod crash_fixture;

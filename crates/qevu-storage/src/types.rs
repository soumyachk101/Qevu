//! [INPUT]: SQLite errors and the host's validated UUIDs, page sizes and run outcomes.
//! [OUTPUT]: Storage records, operation limits and content-free errors.
//! [POS]: Both history queries and run transitions use these contracts.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use rusqlite::ErrorCode;
use thiserror::Error;
use uuid::Uuid;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum Error {
    #[error("invalid storage input")]
    InvalidInput,
    #[error("record does not exist")]
    NotFound,
    #[error("another generation is active")]
    ActiveRun,
    #[error("run has already ended")]
    TerminalRun,
    #[error("partial output offset is stale")]
    StaleOffset,
    #[error("database is busy")]
    Busy,
    #[error("database schema is unsupported")]
    UnsupportedSchema,
    #[error("storage operation failed")]
    Storage,
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        match error.sqlite_error_code() {
            Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => Self::Busy,
            _ => Self::Storage,
        }
    }
}

pub const MAX_PAGE: u32 = 64;
pub const MAX_MESSAGE_BYTES: usize = 256 * 1024;
pub const MAX_DELTA_BYTES: usize = 16 * 1024;

pub(crate) fn validate_page(limit: u32) -> Result<()> {
    if (1..=MAX_PAGE).contains(&limit) {
        Ok(())
    } else {
        Err(Error::InvalidInput)
    }
}

pub(crate) fn validate_text(text: &str, limit: usize) -> Result<()> {
    if text.len() > limit || text.trim().is_empty() || text.contains('\0') {
        Err(Error::InvalidInput)
    } else {
        Ok(())
    }
}

// Content-bearing records deliberately omit Debug to avoid accidental diagnostic output.
pub struct Conversation {
    pub id: Uuid,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Role {
    User,
    Assistant,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RunState {
    Running,
    Completed,
    Cancelled,
    Failed,
    Interrupted,
}

pub struct Message {
    pub id: Uuid,
    pub branch_id: Uuid,
    pub parent_id: Option<Uuid>,
    pub ordinal: i64,
    pub role: Role,
    pub content: String,
    pub created_at: i64,
    pub run: Option<(Uuid, RunState)>,
}

// Content-bearing records deliberately omit Debug to avoid accidental diagnostic output.
pub struct Branch {
    pub id: Uuid,
    pub conversation_id: Uuid,
    pub ancestor_message_id: Option<Uuid>,
    pub ancestor_ordinal: Option<i64>,
    pub is_root: bool,
    pub own_messages: usize,
    pub created_at: i64,
    pub preview: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExportFormat {
    Markdown,
    Json,
}

pub struct StartedRun {
    pub id: Uuid,
    pub user_message_id: Uuid,
    pub assistant_message_id: Uuid,
}

#[derive(Clone, Copy)]
pub enum Failure {
    Runtime,
    ContextLimit,
}

#[derive(Clone, Copy)]
pub enum Outcome {
    Completed,
    Cancelled,
    Failed(Failure),
}

#[derive(Clone, Copy)]
pub struct TokenCounts {
    pub input: u32,
    pub output: u32,
}

/// UTC milliseconds since the Unix epoch.
pub(crate) fn now_ms() -> Result<i64> {
    use std::time::{SystemTime, UNIX_EPOCH};
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::Storage)?;
    elapsed.as_millis().try_into().map_err(|_| Error::Storage)
}

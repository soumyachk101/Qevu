//! [INPUT]: Validated local document paths, SQLite storage, and project-scoped queries.
//! [OUTPUT]: Bounded ingestion, chunking, FTS5 indexing, hybrid retrieval, citation verification, and abstention.
//! [POS]: Project knowledge base and evidence-grounded RAG engine isolated per project_id.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

pub mod chunker;
pub mod parser;
pub mod retrieval;
pub mod security;
pub mod store;

pub use chunker::{chunk_document, DocumentChunk};
pub use parser::{classify_path, parse_bytes, DocumentFormat, ExtractedPage, ParsedDocument};
pub use retrieval::{
    build_grounded_context, retrieve, verify_citations, CitationVerification, EvidenceStatus,
    GroundedContext, RetrievalConfig, RetrievalResult, RetrievedChunk, VerifiedCitation,
};
pub use security::{
    preview_inputs, ImportPreview, PreviewCandidate, PreviewSkipped, SkipReason,
    MAX_CHUNKS_PER_DOCUMENT, MAX_EXPANDED_BYTES, MAX_FILES_PER_IMPORT, MAX_FILE_BYTES,
};
pub use store::{
    ImportFailure, ImportReport, Project, ProjectIndex, ProjectSource, SourceChunkView, SourceView,
};

use thiserror::Error;

pub type Result<T> = std::result::Result<T, Error>;

pub(crate) fn serialize_uuid<S: serde::Serializer>(
    id: &qevu_storage::Uuid,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    serializer.serialize_str(&id.to_string())
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum Error {
    #[error("invalid retrieval input")]
    InvalidInput,
    #[error("unsafe path or symlink escape")]
    UnsafePath,
    #[error("record does not exist")]
    NotFound,
    #[error("file exceeds size limit")]
    OversizedFile,
    #[error("import exceeds file count limit")]
    TooManyFiles,
    #[error("binary file rejected")]
    BinaryFile,
    #[error("secret file or credential pattern rejected")]
    SecretDetected,
    #[error("unsupported or macro-enabled document")]
    UnsafeDocument,
    #[error("malformed document")]
    MalformedDocument,
    #[error("resource limit exceeded")]
    ResourceLimit,
    #[error("temporary mode cannot modify durable project indexes")]
    TemporaryStore,
    #[error("storage operation failed")]
    Storage,
}

impl From<qevu_storage::Error> for Error {
    fn from(error: qevu_storage::Error) -> Self {
        match error {
            qevu_storage::Error::InvalidInput => Self::InvalidInput,
            qevu_storage::Error::NotFound => Self::NotFound,
            _ => Self::Storage,
        }
    }
}

impl From<rusqlite::Error> for Error {
    fn from(_: rusqlite::Error) -> Self {
        Self::Storage
    }
}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        match error.kind() {
            std::io::ErrorKind::NotFound => Self::NotFound,
            std::io::ErrorKind::InvalidInput => Self::InvalidInput,
            _ => Self::Storage,
        }
    }
}

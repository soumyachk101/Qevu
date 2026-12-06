//! [INPUT]: Durable Store connection, validated import previews, and project-scoped requests.
//! [OUTPUT]: Transactional project/document/chunk/citation persistence and FTS5 cache management.
//! [POS]: Enforces strict project_id isolation and clean deletion across SQLite tables, FTS5, and caches.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::chunker::{chunk_document, sha256_hex};
use crate::parser::{classify_path, parse_bytes};
use crate::retrieval::{
    retrieve, RetrievalConfig, RetrievalResult, RetrievedChunk, VerifiedCitation,
};
use crate::security::{
    preview_inputs, read_bounded_bytes, ImportPreview, PreviewSkipped, SkipReason,
};
use crate::{Error, Result};
use qevu_storage::{Store, Uuid};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    #[serde(serialize_with = "crate::serialize_uuid")]
    pub id: Uuid,
    pub name: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub document_count: usize,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSource {
    #[serde(serialize_with = "crate::serialize_uuid")]
    pub id: Uuid,
    #[serde(serialize_with = "crate::serialize_uuid")]
    pub project_id: Uuid,
    pub display_name: String,
    pub relative_path: String,
    pub media_type: String,
    pub content_hash: String,
    pub byte_size: u64,
    pub page_count: Option<u32>,
    pub line_count: usize,
    pub chunk_count: usize,
    pub status: String,
    pub created_at: i64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceChunkView {
    pub ordinal: usize,
    pub page: Option<u32>,
    pub line_start: usize,
    pub line_end: usize,
    pub text: String,
    pub content_hash: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceView {
    pub document: ProjectSource,
    pub chunks: Vec<SourceChunkView>,
    pub highlighted_page: Option<u32>,
    pub highlighted_line_start: Option<usize>,
    pub highlighted_line_end: Option<usize>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportFailure {
    pub relative_path: String,
    pub reason: SkipReason,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub imported_count: usize,
    pub replaced_count: usize,
    pub chunk_count: usize,
    pub skipped: Vec<PreviewSkipped>,
    pub failed: Vec<ImportFailure>,
}

type ProjectQueryCache = HashMap<Uuid, HashMap<(String, usize), RetrievalResult>>;

#[derive(Default)]
pub struct ProjectIndex {
    caches: Mutex<ProjectQueryCache>,
}

impl ProjectIndex {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn invalidate_project_cache(&self, project_id: Uuid) {
        if let Ok(mut caches) = self.caches.lock() {
            caches.remove(&project_id);
        }
    }

    pub fn cached_entries_for_project(&self, project_id: Uuid) -> usize {
        self.caches
            .lock()
            .ok()
            .and_then(|caches| caches.get(&project_id).map(HashMap::len))
            .unwrap_or(0)
    }

    pub fn create_project(&self, store: &mut Store, name: &str) -> Result<Project> {
        ensure_durable(store)?;
        let trimmed = name.trim();
        if trimmed.is_empty() || trimmed.len() > 128 || trimmed.contains('\0') {
            return Err(Error::InvalidInput);
        }
        let id = Uuid::new_v4();
        let now = now_ms()?;
        store.connection().execute(
            "INSERT INTO projects(id, name, created_at, updated_at) VALUES(?1, ?2, ?3, ?3)",
            params![id, trimmed, now],
        )?;
        Ok(Project {
            id,
            name: trimmed.to_owned(),
            created_at: now,
            updated_at: now,
            document_count: 0,
        })
    }

    pub fn list_projects(&self, store: &Store) -> Result<Vec<Project>> {
        if store.is_temporary() {
            return Ok(Vec::new());
        }
        let mut stmt = store.connection().prepare_cached(
            "SELECT p.id, p.name, p.created_at, p.updated_at, count(d.id)
             FROM projects p
             LEFT JOIN documents d ON d.project_id = p.id
             GROUP BY p.id
             ORDER BY p.updated_at DESC, p.id DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            let count: i64 = row.get(4)?;
            Ok(Project {
                id: row.get(0)?,
                name: row.get(1)?,
                created_at: row.get(2)?,
                updated_at: row.get(3)?,
                document_count: usize::try_from(count).unwrap_or(0),
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn require_project(&self, store: &Store, project_id: Uuid) -> Result<()> {
        if store.is_temporary() {
            return Err(Error::NotFound);
        }
        let exists: bool = store.connection().query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1)",
            [project_id],
            |row| row.get(0),
        )?;
        if exists {
            Ok(())
        } else {
            Err(Error::NotFound)
        }
    }

    pub fn delete_project(&self, store: &mut Store, project_id: Uuid) -> Result<()> {
        ensure_durable(store)?;
        let tx = store.connection_mut().transaction()?;
        let affected = tx.execute("DELETE FROM projects WHERE id = ?1", [project_id])?;
        if affected == 0 {
            return Err(Error::NotFound);
        }
        tx.commit()?;
        self.invalidate_project_cache(project_id);
        Ok(())
    }

    pub fn list_sources(&self, store: &Store, project_id: Uuid) -> Result<Vec<ProjectSource>> {
        self.require_project(store, project_id)?;
        let mut stmt = store.connection().prepare_cached(
            "SELECT d.id, d.project_id, d.display_name, d.relative_path, d.media_type,
                    d.content_hash, d.byte_size, d.page_count, d.line_count,
                    count(c.id), d.status, d.created_at
             FROM documents d
             LEFT JOIN chunks c ON c.document_id = d.id
             WHERE d.project_id = ?1
             GROUP BY d.id
             ORDER BY d.created_at DESC, d.relative_path ASC",
        )?;
        let rows = stmt.query_map([project_id], |row| {
            let byte_size: i64 = row.get(6)?;
            let page_count: Option<i64> = row.get(7)?;
            let line_count: i64 = row.get(8)?;
            let chunk_count: i64 = row.get(9)?;
            Ok(ProjectSource {
                id: row.get(0)?,
                project_id: row.get(1)?,
                display_name: row.get(2)?,
                relative_path: row.get(3)?,
                media_type: row.get(4)?,
                content_hash: row.get(5)?,
                byte_size: u64::try_from(byte_size).unwrap_or(0),
                page_count: page_count.and_then(|p| u32::try_from(p).ok()),
                line_count: usize::try_from(line_count).unwrap_or(0),
                chunk_count: usize::try_from(chunk_count).unwrap_or(0),
                status: row.get(10)?,
                created_at: row.get(11)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn open_source(
        &self,
        store: &Store,
        project_id: Uuid,
        document_id: Uuid,
        page: Option<u32>,
        line_start: Option<usize>,
        line_end: Option<usize>,
    ) -> Result<SourceView> {
        self.require_project(store, project_id)?;
        let doc = store
            .connection()
            .query_row(
                "SELECT d.id, d.project_id, d.display_name, d.relative_path, d.media_type,
                        d.content_hash, d.byte_size, d.page_count, d.line_count,
                        (SELECT count(*) FROM chunks c WHERE c.document_id = d.id),
                        d.status, d.created_at
                 FROM documents d
                 WHERE d.id = ?1 AND d.project_id = ?2",
                params![document_id, project_id],
                |row| {
                    let byte_size: i64 = row.get(6)?;
                    let page_count: Option<i64> = row.get(7)?;
                    let line_count: i64 = row.get(8)?;
                    let chunk_count: i64 = row.get(9)?;
                    Ok(ProjectSource {
                        id: row.get(0)?,
                        project_id: row.get(1)?,
                        display_name: row.get(2)?,
                        relative_path: row.get(3)?,
                        media_type: row.get(4)?,
                        content_hash: row.get(5)?,
                        byte_size: u64::try_from(byte_size).unwrap_or(0),
                        page_count: page_count.and_then(|p| u32::try_from(p).ok()),
                        line_count: usize::try_from(line_count).unwrap_or(0),
                        chunk_count: usize::try_from(chunk_count).unwrap_or(0),
                        status: row.get(10)?,
                        created_at: row.get(11)?,
                    })
                },
            )
            .optional()?
            .ok_or(Error::NotFound)?;

        let mut stmt = store.connection().prepare_cached(
            "SELECT ordinal, page, line_start, line_end, text, content_hash
             FROM chunks
             WHERE document_id = ?1 AND project_id = ?2
             ORDER BY ordinal ASC",
        )?;
        let rows = stmt.query_map(params![document_id, project_id], |row| {
            let ordinal: i64 = row.get(0)?;
            let chunk_page: Option<i64> = row.get(1)?;
            let ls: i64 = row.get(2)?;
            let le: i64 = row.get(3)?;
            Ok(SourceChunkView {
                ordinal: usize::try_from(ordinal).unwrap_or(0),
                page: chunk_page.and_then(|p| u32::try_from(p).ok()),
                line_start: usize::try_from(ls).unwrap_or(1),
                line_end: usize::try_from(le).unwrap_or(1),
                text: row.get(4)?,
                content_hash: row.get(5)?,
            })
        })?;
        let chunks = rows.collect::<rusqlite::Result<Vec<_>>>()?;

        Ok(SourceView {
            document: doc,
            chunks,
            highlighted_page: page,
            highlighted_line_start: line_start,
            highlighted_line_end: line_end,
        })
    }

    pub fn preview(&self, inputs: &[PathBuf], explicit_denies: &[String]) -> Result<ImportPreview> {
        preview_inputs(inputs, explicit_denies)
    }

    pub fn import_paths(
        &self,
        store: &mut Store,
        project_id: Uuid,
        inputs: &[PathBuf],
        explicit_denies: &[String],
    ) -> Result<ImportReport> {
        ensure_durable(store)?;
        self.require_project(store, project_id)?;
        let preview = preview_inputs(inputs, explicit_denies)?;

        struct PreparedDoc {
            relative_path: String,
            display_name: String,
            media_type: String,
            content_hash: String,
            byte_size: u64,
            page_count: Option<u32>,
            line_count: usize,
            chunks: Vec<crate::chunker::DocumentChunk>,
        }

        let mut prepared = Vec::new();
        let mut failed = Vec::new();

        for item in &preview.included {
            let Some(format) = classify_path(&item.path) else {
                failed.push(ImportFailure {
                    relative_path: item.relative_path.clone(),
                    reason: SkipReason::Unsupported,
                });
                continue;
            };
            let (bytes, actual_len) = match read_bounded_bytes(&item.path) {
                Ok(data) => data,
                Err(Error::OversizedFile) => {
                    failed.push(ImportFailure {
                        relative_path: item.relative_path.clone(),
                        reason: SkipReason::Oversized,
                    });
                    continue;
                }
                Err(Error::UnsafePath) => {
                    failed.push(ImportFailure {
                        relative_path: item.relative_path.clone(),
                        reason: SkipReason::Symlink,
                    });
                    continue;
                }
                Err(_) => {
                    failed.push(ImportFailure {
                        relative_path: item.relative_path.clone(),
                        reason: SkipReason::Malformed,
                    });
                    continue;
                }
            };
            let parsed = match parse_bytes(format, &bytes) {
                Ok(doc) => doc,
                Err(Error::BinaryFile) => {
                    failed.push(ImportFailure {
                        relative_path: item.relative_path.clone(),
                        reason: SkipReason::Binary,
                    });
                    continue;
                }
                Err(Error::SecretDetected) => {
                    failed.push(ImportFailure {
                        relative_path: item.relative_path.clone(),
                        reason: SkipReason::Secret,
                    });
                    continue;
                }
                Err(Error::UnsafeDocument)
                | Err(Error::MalformedDocument)
                | Err(Error::ResourceLimit) => {
                    failed.push(ImportFailure {
                        relative_path: item.relative_path.clone(),
                        reason: SkipReason::Malformed,
                    });
                    continue;
                }
                Err(err) => return Err(err),
            };
            let chunks = match chunk_document(&parsed) {
                Ok(c) => c,
                Err(_) => {
                    failed.push(ImportFailure {
                        relative_path: item.relative_path.clone(),
                        reason: SkipReason::Malformed,
                    });
                    continue;
                }
            };
            let page_count = parsed.pages.iter().filter_map(|p| p.page).max();
            prepared.push(PreparedDoc {
                relative_path: item.relative_path.clone(),
                display_name: item.display_name.clone(),
                media_type: parsed.media_type,
                content_hash: sha256_hex(&bytes),
                byte_size: actual_len,
                page_count,
                line_count: parsed.total_lines,
                chunks,
            });
        }

        let now = now_ms()?;
        let tx = store.connection_mut().transaction()?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1)",
            [project_id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(Error::NotFound);
        }

        let mut imported_count = 0usize;
        let mut replaced_count = 0usize;
        let mut chunk_count = 0usize;

        for doc in prepared {
            let deleted = tx.execute(
                "DELETE FROM documents WHERE project_id = ?1 AND relative_path = ?2",
                params![project_id, &doc.relative_path],
            )?;
            if deleted > 0 {
                replaced_count += 1;
            }
            let doc_id = Uuid::new_v4();
            let byte_size = i64::try_from(doc.byte_size).map_err(|_| Error::OversizedFile)?;
            let page_count = doc.page_count.map(i64::from);
            let line_count = i64::try_from(doc.line_count).map_err(|_| Error::ResourceLimit)?;
            tx.execute(
                "INSERT INTO documents(
                    id, project_id, display_name, relative_path, media_type,
                    content_hash, managed_path, byte_size, page_count, line_count, status, created_at
                ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'ready', ?11)",
                params![
                    doc_id,
                    project_id,
                    &doc.display_name,
                    &doc.relative_path,
                    &doc.media_type,
                    &doc.content_hash,
                    &doc.relative_path,
                    byte_size,
                    page_count,
                    line_count,
                    now
                ],
            )?;
            for chunk in &doc.chunks {
                let chunk_id = Uuid::new_v4();
                tx.execute(
                    "INSERT INTO chunks(
                        id, document_id, project_id, ordinal, text, content_hash,
                        page, line_start, line_end, token_estimate
                    ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    params![
                        chunk_id,
                        doc_id,
                        project_id,
                        i64::try_from(chunk.ordinal).map_err(|_| Error::ResourceLimit)?,
                        &chunk.text,
                        &chunk.content_hash,
                        chunk.page.map(i64::from),
                        i64::try_from(chunk.line_start).map_err(|_| Error::ResourceLimit)?,
                        i64::try_from(chunk.line_end).map_err(|_| Error::ResourceLimit)?,
                        i64::try_from(chunk.token_estimate).map_err(|_| Error::ResourceLimit)?,
                    ],
                )?;
                chunk_count += 1;
            }
            imported_count += 1;
        }

        tx.execute(
            "UPDATE projects SET updated_at = max(updated_at, ?2) WHERE id = ?1",
            params![project_id, now],
        )?;
        tx.commit()?;
        self.invalidate_project_cache(project_id);

        Ok(ImportReport {
            imported_count,
            replaced_count,
            chunk_count,
            skipped: preview.skipped,
            failed,
        })
    }

    pub fn search(
        &self,
        store: &Store,
        project_id: Uuid,
        query: &str,
        config: RetrievalConfig,
    ) -> Result<RetrievalResult> {
        self.require_project(store, project_id)?;
        let key = (query.trim().to_owned(), config.top_k);
        if let Ok(caches) = self.caches.lock() {
            if let Some(cached) = caches.get(&project_id).and_then(|m| m.get(&key)) {
                return Ok(cached.clone());
            }
        }
        let result = retrieve(store.connection(), project_id, query, config)?;
        if let Ok(mut caches) = self.caches.lock() {
            let project_cache = caches.entry(project_id).or_default();
            if project_cache.len() >= 64 {
                project_cache.clear();
            }
            project_cache.insert(key, result.clone());
        }
        Ok(result)
    }

    pub fn save_citations(
        &self,
        store: &mut Store,
        message_id: Uuid,
        project_id: Uuid,
        retrieved: &[RetrievedChunk],
        citations: &[VerifiedCitation],
    ) -> Result<()> {
        if store.is_temporary() || citations.is_empty() {
            return Ok(());
        }
        let chunk_by_id: HashMap<&str, &RetrievedChunk> = retrieved
            .iter()
            .map(|c| (c.citation_id.as_str(), c))
            .collect();
        let tx = store.connection_mut().transaction()?;
        for cite in citations {
            let Some(chunk) = chunk_by_id.get(cite.citation_id.as_str()) else {
                continue;
            };
            if chunk.project_id != project_id {
                return Err(Error::InvalidInput);
            }
            let snippet: String = chunk.text.chars().take(240).collect();
            tx.execute(
                "INSERT INTO message_citations(
                    id, message_id, project_id, document_id, chunk_id,
                    citation_id, display_name, page, line_start, line_end, snippet
                ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    Uuid::new_v4(),
                    message_id,
                    project_id,
                    chunk.document_id,
                    chunk.chunk_id,
                    &cite.citation_id,
                    &cite.display_name,
                    cite.page.map(i64::from),
                    i64::try_from(cite.line_start).map_err(|_| Error::ResourceLimit)?,
                    i64::try_from(cite.line_end).map_err(|_| Error::ResourceLimit)?,
                    snippet,
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn message_citations(
        &self,
        store: &Store,
        message_id: Uuid,
    ) -> Result<Vec<VerifiedCitation>> {
        if store.is_temporary() {
            return Ok(Vec::new());
        }
        let mut stmt = store.connection().prepare_cached(
            "SELECT citation_id, project_id, document_id, chunk_id,
                    display_name, page, line_start, line_end, snippet
             FROM message_citations
             WHERE message_id = ?1
             ORDER BY rowid ASC",
        )?;
        let rows = stmt.query_map([message_id], |row| {
            let page: Option<i64> = row.get(5)?;
            let ls: i64 = row.get(6)?;
            let le: i64 = row.get(7)?;
            Ok(VerifiedCitation {
                citation_id: row.get(0)?,
                project_id: row.get(1)?,
                document_id: row.get(2)?,
                chunk_id: row.get(3)?,
                display_name: row.get(4)?,
                page: page.and_then(|p| u32::try_from(p).ok()),
                line_start: usize::try_from(ls).unwrap_or(1),
                line_end: usize::try_from(le).unwrap_or(1),
                snippet: row.get(8)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

fn ensure_durable(store: &Store) -> Result<()> {
    if store.is_temporary() {
        Err(Error::TemporaryStore)
    } else {
        Ok(())
    }
}

fn now_ms() -> Result<i64> {
    use std::time::{SystemTime, UNIX_EPOCH};
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::Storage)?;
    elapsed.as_millis().try_into().map_err(|_| Error::Storage)
}

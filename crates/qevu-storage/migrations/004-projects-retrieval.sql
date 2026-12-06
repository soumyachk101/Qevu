-- [INPUT]: Version 3 conversations, FTS5 search, projects, and personal memory tables.
-- [OUTPUT]: Project documents, chunks, FTS5 chunk index, and citation provenance tables at version 4.
-- [POS]: Durable retrieval storage scoped strictly by project_id with cascading cleanup.
-- [PROTOCOL]: Update this header on change, then check AGENTS.md
ALTER TABLE projects ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX project_recency ON projects(updated_at DESC, id DESC);

CREATE TABLE documents(
    id BLOB PRIMARY KEY NOT NULL CHECK(length(id) = 16),
    project_id BLOB NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    display_name TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    media_type TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    managed_path TEXT NOT NULL,
    byte_size INTEGER NOT NULL CHECK(byte_size >= 0),
    page_count INTEGER CHECK(page_count IS NULL OR page_count > 0),
    line_count INTEGER NOT NULL CHECK(line_count >= 0),
    status TEXT NOT NULL CHECK(status IN ('ready','failed')),
    created_at INTEGER NOT NULL,
    UNIQUE(project_id, relative_path)
) STRICT;
CREATE INDEX document_project ON documents(project_id, created_at DESC, id DESC);

CREATE TABLE chunks(
    search_row INTEGER PRIMARY KEY,
    id BLOB UNIQUE NOT NULL CHECK(length(id) = 16),
    document_id BLOB NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    project_id BLOB NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK(ordinal > 0),
    text TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    page INTEGER CHECK(page IS NULL OR page > 0),
    line_start INTEGER NOT NULL CHECK(line_start > 0),
    line_end INTEGER NOT NULL CHECK(line_end >= line_start),
    token_estimate INTEGER NOT NULL CHECK(token_estimate >= 0),
    UNIQUE(document_id, ordinal)
) STRICT;
CREATE INDEX chunk_document ON chunks(document_id, ordinal);
CREATE INDEX chunk_project ON chunks(project_id, document_id, ordinal);

CREATE VIRTUAL TABLE chunk_search USING fts5(
    text,
    content=chunks,
    content_rowid=search_row,
    tokenize='unicode61'
);

CREATE TRIGGER chunk_insert AFTER INSERT ON chunks BEGIN
    INSERT INTO chunk_search(rowid, text) VALUES(new.search_row, new.text);
END;
CREATE TRIGGER chunk_delete AFTER DELETE ON chunks BEGIN
    INSERT INTO chunk_search(chunk_search, rowid, text) VALUES('delete', old.search_row, old.text);
END;
CREATE TRIGGER chunk_update AFTER UPDATE OF text ON chunks BEGIN
    INSERT INTO chunk_search(chunk_search, rowid, text) VALUES('delete', old.search_row, old.text);
    INSERT INTO chunk_search(rowid, text) VALUES(new.search_row, new.text);
END;

CREATE TABLE message_citations(
    id BLOB PRIMARY KEY NOT NULL CHECK(length(id) = 16),
    message_id BLOB NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    project_id BLOB NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    document_id BLOB NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    chunk_id BLOB NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
    citation_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    page INTEGER CHECK(page IS NULL OR page > 0),
    line_start INTEGER NOT NULL CHECK(line_start > 0),
    line_end INTEGER NOT NULL CHECK(line_end >= line_start),
    snippet TEXT NOT NULL
) STRICT;
CREATE INDEX message_citation_message ON message_citations(message_id);
CREATE INDEX message_citation_project ON message_citations(project_id);

INSERT INTO schema_migrations VALUES(4);
PRAGMA user_version = 4;

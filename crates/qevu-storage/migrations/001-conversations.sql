-- [INPUT]: An empty application database inside the migration transaction.
-- [OUTPUT]: Conversation, ancestry, run and provenance tables at version 1.
-- [POS]: The durable and temporary stores share this schema.
-- [PROTOCOL]: Update this header on change, then check AGENTS.md
CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY);
CREATE TABLE projects(id BLOB PRIMARY KEY NOT NULL, name TEXT NOT NULL) STRICT;
CREATE TABLE conversations(
    search_row INTEGER PRIMARY KEY,
    id BLOB UNIQUE NOT NULL CHECK(length(id) = 16),
    title TEXT NOT NULL,
    project_id BLOB REFERENCES projects(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX conversation_recency ON conversations(updated_at DESC, id DESC);

CREATE TABLE branches(
    id BLOB PRIMARY KEY NOT NULL,
    conversation_id BLOB NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    ancestor_message_id BLOB,
    UNIQUE(conversation_id, id),
    FOREIGN KEY(conversation_id, ancestor_message_id)
        REFERENCES messages(conversation_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE messages(
    search_row INTEGER PRIMARY KEY,
    id BLOB UNIQUE NOT NULL,
    conversation_id BLOB NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    branch_id BLOB NOT NULL,
    parent_id BLOB,
    ordinal INTEGER NOT NULL CHECK(ordinal > 0),
    role TEXT NOT NULL CHECK(role IN ('user','assistant')),
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(conversation_id, id),
    UNIQUE(conversation_id, ordinal),
    FOREIGN KEY(conversation_id, branch_id) REFERENCES branches(conversation_id, id)
        DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(conversation_id, parent_id) REFERENCES messages(conversation_id, id)
        DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE runs(
    id BLOB PRIMARY KEY NOT NULL,
    message_id BLOB UNIQUE NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('running','completed','cancelled','failed','interrupted')),
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    error_code TEXT,
    input_tokens INTEGER CHECK(input_tokens >= 0),
    output_tokens INTEGER CHECK(output_tokens >= 0),
    CHECK((state = 'running') = (finished_at IS NULL)),
    CHECK((state = 'failed') = (error_code IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX single_active_run ON runs(state) WHERE state = 'running';

CREATE TABLE attachments(
    id BLOB PRIMARY KEY NOT NULL,
    message_id BLOB NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    display_name TEXT NOT NULL,
    media_type TEXT NOT NULL,
    content_hash TEXT NOT NULL
) STRICT;
CREATE INDEX attachment_message ON attachments(message_id);
CREATE TABLE sources(
    id BLOB PRIMARY KEY NOT NULL,
    message_id BLOB NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    display_name TEXT NOT NULL,
    locator TEXT NOT NULL
) STRICT;
CREATE INDEX source_message ON sources(message_id);
CREATE TABLE settings(key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT;
INSERT INTO schema_migrations VALUES(1);
PRAGMA user_version = 1;

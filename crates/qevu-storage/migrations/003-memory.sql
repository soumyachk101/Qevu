-- [INPUT]: Version 2 durable conversations, projects, messages and settings.
-- [OUTPUT]: Approved facts, their FTS5 index, and generated summaries with message coverage.
-- [POS]: The store applies this migration only to durable databases.
-- [PROTOCOL]: Update this header on change, then check AGENTS.md
CREATE TABLE memory_facts(
    search_row INTEGER PRIMARY KEY,
    id BLOB UNIQUE NOT NULL CHECK(length(id)=16),
    text TEXT NOT NULL,
    source_conversation_id BLOB NOT NULL,
    source_ordinal INTEGER NOT NULL,
    project_id BLOB REFERENCES projects(id) ON DELETE CASCADE,
    approved_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY(source_conversation_id, source_ordinal)
        REFERENCES messages(conversation_id, ordinal) ON DELETE CASCADE
) STRICT;
CREATE INDEX memory_scope_page ON memory_facts(project_id, id);
CREATE INDEX memory_fact_source ON memory_facts(source_conversation_id, source_ordinal);

CREATE TABLE conversation_summaries(
    conversation_id BLOB PRIMARY KEY NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    first_ordinal INTEGER NOT NULL CHECK(first_ordinal > 0),
    last_ordinal INTEGER NOT NULL CHECK(last_ordinal >= first_ordinal),
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
) STRICT;

CREATE VIRTUAL TABLE memory_search USING fts5(text, content=memory_facts, content_rowid=search_row);
CREATE TRIGGER memory_insert AFTER INSERT ON memory_facts BEGIN
    INSERT INTO memory_search(rowid,text) VALUES(new.search_row,new.text);
END;
CREATE TRIGGER memory_delete AFTER DELETE ON memory_facts BEGIN
    INSERT INTO memory_search(memory_search,rowid,text) VALUES('delete',old.search_row,old.text);
    DELETE FROM conversation_summaries WHERE conversation_id=old.source_conversation_id
        AND old.source_ordinal BETWEEN first_ordinal AND last_ordinal;
END;
CREATE TRIGGER memory_update AFTER UPDATE OF text ON memory_facts BEGIN
    INSERT INTO memory_search(memory_search,rowid,text) VALUES('delete',old.search_row,old.text);
    INSERT INTO memory_search(rowid,text) VALUES(new.search_row,new.text);
    DELETE FROM conversation_summaries WHERE conversation_id=old.source_conversation_id
        AND old.source_ordinal BETWEEN first_ordinal AND last_ordinal;
END;
CREATE TRIGGER summary_message_delete AFTER DELETE ON messages BEGIN
    DELETE FROM conversation_summaries WHERE conversation_id=old.conversation_id
        AND old.ordinal BETWEEN first_ordinal AND last_ordinal;
END;
CREATE TRIGGER summary_message_edit AFTER UPDATE OF content ON messages BEGIN
    DELETE FROM conversation_summaries WHERE conversation_id=old.conversation_id
        AND old.ordinal BETWEEN first_ordinal AND last_ordinal;
END;
-- Facts retain approval only within the scope in which the user approved them.
CREATE TRIGGER memory_scope_change BEFORE UPDATE OF project_id ON conversations
WHEN old.project_id IS NOT new.project_id BEGIN
    DELETE FROM memory_facts WHERE source_conversation_id=old.id;
    DELETE FROM conversation_summaries WHERE conversation_id=old.id;
END;

INSERT INTO schema_migrations VALUES(3);
PRAGMA user_version = 3;

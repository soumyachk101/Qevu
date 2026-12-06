-- [INPUT]: Version 1 conversations and messages.
-- [OUTPUT]: FTS5 title and message indexes with transactional maintenance.
-- [POS]: Durable stores backfill history before enabling indexed search.
-- [PROTOCOL]: Update this header on change, then check AGENTS.md
CREATE VIRTUAL TABLE title_search USING fts5(title, content=conversations, content_rowid=search_row);
CREATE VIRTUAL TABLE message_search USING fts5(content, content=messages, content_rowid=search_row);
INSERT INTO title_search(title_search) VALUES('rebuild');
INSERT INTO message_search(message_search) VALUES('rebuild');

CREATE TRIGGER title_insert AFTER INSERT ON conversations BEGIN
    INSERT INTO title_search(rowid, title) VALUES(new.search_row, new.title);
END;
CREATE TRIGGER title_delete AFTER DELETE ON conversations BEGIN
    INSERT INTO title_search(title_search, rowid, title) VALUES('delete', old.search_row, old.title);
END;
CREATE TRIGGER title_update AFTER UPDATE OF title ON conversations BEGIN
    INSERT INTO title_search(title_search, rowid, title) VALUES('delete', old.search_row, old.title);
    INSERT INTO title_search(rowid, title) VALUES(new.search_row, new.title);
END;
CREATE TRIGGER message_insert AFTER INSERT ON messages BEGIN
    INSERT INTO message_search(rowid, content) VALUES(new.search_row, new.content);
END;
CREATE TRIGGER message_delete AFTER DELETE ON messages BEGIN
    INSERT INTO message_search(message_search, rowid, content) VALUES('delete', old.search_row, old.content);
END;
CREATE TRIGGER message_update AFTER UPDATE OF content ON messages BEGIN
    INSERT INTO message_search(message_search, rowid, content) VALUES('delete', old.search_row, old.content);
    INSERT INTO message_search(rowid, content) VALUES(new.search_row, new.content);
END;
INSERT INTO schema_migrations VALUES(2);
PRAGMA user_version = 2;

//! [INPUT]: Store connection, UUIDs, bounded page sizes and a literal search phrase.
//! [OUTPUT]: Conversation creation, recency pages, ordered messages, bounded inference history and deletion.
//! [POS]: Durable search reads FTS5. Temporary search scans only the private memory database.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::*;
use rusqlite::{params, Params, Row};

/// Continue after the last returned (updated_at, id) pair, in descending order.
pub type HistoryCursor = (i64, Uuid);

pub struct RecentTurns {
    /// Completed (user, assistant) pairs, oldest first.
    pub pairs: Vec<(String, String)>,
    /// Includes incomplete turns and completed turns outside the requested window.
    pub omitted: usize,
}

pub struct CompletedTurn {
    pub user_ordinal: i64,
    pub user: String,
    pub assistant_ordinal: i64,
    pub assistant: String,
}

impl Store {
    pub fn create_conversation(&mut self, title: &str) -> Result<Uuid> {
        validate_text(title, 256)?;
        let id = Uuid::new_v4();
        let tx = self.db.transaction()?;
        let now = now_ms()?;
        tx.execute(
            "INSERT INTO conversations(id,title,created_at,updated_at) VALUES(?1,?2,?3,?3)",
            params![id, title, now],
        )?;
        // The initial branch shares the conversation UUID in the branch namespace.
        tx.execute(
            "INSERT INTO branches(id,conversation_id) VALUES(?1,?1)",
            [id],
        )?;
        tx.commit()?;
        Ok(id)
    }

    pub fn conversations(
        &self,
        after: Option<HistoryCursor>,
        limit: u32,
    ) -> Result<Vec<Conversation>> {
        validate_page(limit)?;
        self.conversation_page(
            "SELECT id,title,created_at,updated_at FROM conversations
             WHERE ?1 IS NULL OR (updated_at,id)<(?1,?2)
             ORDER BY updated_at DESC,id DESC LIMIT ?3",
            params![after.map(|p| p.0), after.map(|p| p.1), limit],
        )
    }

    pub fn search(
        &self,
        phrase: &str,
        after: Option<HistoryCursor>,
        limit: u32,
    ) -> Result<Vec<Conversation>> {
        validate_page(limit)?;
        validate_text(phrase, 256)?;
        let phrase = phrase.trim();
        let (sql, pattern) = if self.temporary {
            (
                "SELECT id,title,created_at,updated_at FROM conversations c
                 WHERE (?1 IS NULL OR (updated_at,id)<(?1,?2)) AND
                   (instr(lower(title),lower(?4))>0 OR EXISTS(
                     SELECT 1 FROM messages WHERE conversation_id=c.id
                     AND instr(lower(content),lower(?4))>0))
                 ORDER BY updated_at DESC,id DESC LIMIT ?3",
                phrase.to_owned(),
            )
        } else {
            (
                "SELECT id,title,created_at,updated_at FROM conversations
                 WHERE (?1 IS NULL OR (updated_at,id)<(?1,?2)) AND id IN (
                   SELECT c.id FROM title_search(?4) f JOIN conversations c ON c.search_row=f.rowid
                   UNION SELECT m.conversation_id FROM message_search(?4) f
                         JOIN messages m ON m.search_row=f.rowid)
                 ORDER BY updated_at DESC,id DESC LIMIT ?3",
                format!("\"{}\"", phrase.replace('"', "\"\"")),
            )
        };
        self.conversation_page(
            sql,
            params![after.map(|p| p.0), after.map(|p| p.1), limit, pattern],
        )
    }

    fn conversation_page(&self, sql: &str, args: impl Params) -> Result<Vec<Conversation>> {
        let mut stmt = self.db.prepare_cached(sql)?;
        let rows = stmt.query_map(args, |row| {
            Ok(Conversation {
                id: row.get(0)?,
                title: row.get(1)?,
                created_at: row.get(2)?,
                updated_at: row.get(3)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Ordinals start at one. Pass zero to read the first page of the root branch.
    pub fn history(&self, id: Uuid, after_ordinal: i64, limit: u32) -> Result<Vec<Message>> {
        self.lineage_history(id, id, after_ordinal, limit)
    }

    /// Read ordered messages along a specific branch's ancestry chain.
    pub fn branch_history(
        &self,
        conversation: Uuid,
        branch: Uuid,
        after_ordinal: i64,
        limit: u32,
    ) -> Result<Vec<Message>> {
        self.require_branch(conversation, branch)?;
        self.lineage_history(conversation, branch, after_ordinal, limit)
    }

    fn lineage_history(
        &self,
        conversation: Uuid,
        branch: Uuid,
        after_ordinal: i64,
        limit: u32,
    ) -> Result<Vec<Message>> {
        validate_page(limit)?;
        if after_ordinal < 0 {
            return Err(Error::InvalidInput);
        }
        let mut stmt = self.db.prepare_cached(
            "WITH RECURSIVE lineage(id, parent_id) AS (
                SELECT m.id, m.parent_id
                FROM messages m
                WHERE m.conversation_id = ?1
                  AND m.id = coalesce(
                      (SELECT id FROM messages WHERE conversation_id = ?1 AND branch_id = ?2 ORDER BY ordinal DESC LIMIT 1),
                      (SELECT ancestor_message_id FROM branches WHERE conversation_id = ?1 AND id = ?2)
                  )
                UNION ALL
                SELECT m.id, m.parent_id
                FROM messages m
                JOIN lineage l ON m.id = l.parent_id
                WHERE m.conversation_id = ?1
            )
            SELECT m.id, m.branch_id, m.parent_id, m.ordinal, m.role, m.content, m.created_at, r.id, r.state
            FROM lineage l
            JOIN messages m ON m.conversation_id = ?1 AND m.id = l.id
            LEFT JOIN runs r ON r.message_id = m.id
            WHERE m.ordinal > ?3
            ORDER BY m.ordinal ASC
            LIMIT ?4",
        )?;
        let rows = stmt.query_map(params![conversation, branch, after_ordinal, limit], message)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn require_conversation(&self, id: Uuid) -> Result<()> {
        let exists: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM conversations WHERE id=?1)",
            [id],
            |row| row.get(0),
        )?;
        if exists {
            Ok(())
        } else {
            Err(Error::NotFound)
        }
    }

    /// Read before starting the next run so that it does not count as omitted history.
    pub fn recent_turns(&self, id: Uuid, limit: u32) -> Result<RecentTurns> {
        self.recent_turns_on_branch(id, id, limit)
    }

    /// Read completed (user, assistant) pairs along a branch's ancestry chain.
    pub fn recent_turns_on_branch(
        &self,
        conversation: Uuid,
        branch: Uuid,
        limit: u32,
    ) -> Result<RecentTurns> {
        validate_page(limit)?;
        self.require_branch(conversation, branch)?;
        let total: i64 = self.db.query_row(
            "WITH RECURSIVE lineage(id, parent_id) AS (
                SELECT m.id, m.parent_id
                FROM messages m
                WHERE m.conversation_id = ?1
                  AND m.id = coalesce(
                      (SELECT id FROM messages WHERE conversation_id = ?1 AND branch_id = ?2 ORDER BY ordinal DESC LIMIT 1),
                      (SELECT ancestor_message_id FROM branches WHERE conversation_id = ?1 AND id = ?2)
                  )
                UNION ALL
                SELECT m.id, m.parent_id
                FROM messages m
                JOIN lineage l ON m.id = l.parent_id
                WHERE m.conversation_id = ?1
            )
            SELECT count(*) FROM lineage l
            JOIN messages m ON m.conversation_id = ?1 AND m.id = l.id
            WHERE m.role = 'assistant'",
            params![conversation, branch],
            |row| row.get(0),
        )?;
        let mut stmt = self.db.prepare_cached(
            "WITH RECURSIVE lineage(id, parent_id) AS (
                SELECT m.id, m.parent_id
                FROM messages m
                WHERE m.conversation_id = ?1
                  AND m.id = coalesce(
                      (SELECT id FROM messages WHERE conversation_id = ?1 AND branch_id = ?2 ORDER BY ordinal DESC LIMIT 1),
                      (SELECT ancestor_message_id FROM branches WHERE conversation_id = ?1 AND id = ?2)
                  )
                UNION ALL
                SELECT m.id, m.parent_id
                FROM messages m
                JOIN lineage l ON m.id = l.parent_id
                WHERE m.conversation_id = ?1
            )
            SELECT u.content, a.content
            FROM lineage la
            JOIN messages a ON a.conversation_id = ?1 AND a.id = la.id
            JOIN runs r ON r.message_id = a.id AND r.state = 'completed'
            JOIN lineage lu ON lu.id = a.parent_id
            JOIN messages u ON u.conversation_id = a.conversation_id AND u.id = lu.id
            WHERE a.role = 'assistant' AND u.role = 'user'
            ORDER BY a.ordinal DESC
            LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![conversation, branch, limit], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?;
        let mut pairs = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        pairs.reverse();
        Ok(RecentTurns {
            omitted: usize::try_from(total)
                .map_err(|_| Error::Storage)?
                .checked_sub(pairs.len())
                .ok_or(Error::Storage)?,
            pairs,
        })
    }

    /// Returns up to 2048 completed consecutive (user, assistant) turns in chronological order,
    /// along with the next available ordinal for a new user turn.
    pub fn completed_turns(&self, id: Uuid) -> Result<(Vec<CompletedTurn>, i64)> {
        self.require_conversation(id)?;
        let next_ordinal: i64 = self.db.query_row(
            "SELECT coalesce(max(ordinal), 0) + 1 FROM messages WHERE conversation_id=?1",
            [id],
            |row| row.get(0),
        )?;
        let mut stmt = self.db.prepare_cached(
            "SELECT u.ordinal, u.content, a.ordinal, a.content FROM messages a
             JOIN runs r ON r.message_id=a.id AND r.state='completed'
             JOIN messages u ON u.conversation_id=a.conversation_id AND u.id=a.parent_id
             WHERE a.conversation_id=?1 AND a.role='assistant' AND u.role='user'
               AND a.ordinal=u.ordinal+1 AND trim(u.content)!='' AND trim(a.content)!=''
             ORDER BY a.ordinal DESC LIMIT 2048",
        )?;
        let rows = stmt.query_map([id], |row| {
            Ok(CompletedTurn {
                user_ordinal: row.get(0)?,
                user: row.get(1)?,
                assistant_ordinal: row.get(2)?,
                assistant: row.get(3)?,
            })
        })?;
        let mut turns = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        turns.reverse();
        Ok((turns, next_ordinal))
    }

    pub fn delete_conversation(&mut self, id: Uuid) -> Result<()> {
        if self
            .db
            .execute("DELETE FROM conversations WHERE id=?1", [id])?
            == 0
        {
            return Err(Error::NotFound);
        }
        Ok(())
    }
}

fn message(row: &Row<'_>) -> rusqlite::Result<Message> {
    let (role, run) = match row.get::<_, String>(4)?.as_str() {
        "user" => (Role::User, None),
        "assistant" => {
            let state = match row.get::<_, String>(8)?.as_str() {
                "running" => RunState::Running,
                "completed" => RunState::Completed,
                "cancelled" => RunState::Cancelled,
                "failed" => RunState::Failed,
                "interrupted" => RunState::Interrupted,
                _ => return Err(rusqlite::Error::InvalidQuery),
            };
            (Role::Assistant, Some((row.get(7)?, state)))
        }
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    Ok(Message {
        id: row.get(0)?,
        branch_id: row.get(1)?,
        parent_id: row.get(2)?,
        ordinal: row.get(3)?,
        role,
        content: row.get(5)?,
        created_at: row.get(6)?,
        run,
    })
}

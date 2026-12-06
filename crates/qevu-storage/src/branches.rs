//! [INPUT]: Conversation and branch UUIDs plus an optional ancestor message UUID.
//! [OUTPUT]: Immutable-ancestor branch creation, branch listing and cascading branch deletion.
//! [POS]: Uses the branches table without mutating ancestor messages or runs.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::*;
use rusqlite::{params, OptionalExtension};

impl Store {
    /// Create a new branch starting after `ancestor_message` without mutating any ancestor rows.
    pub fn create_branch(&mut self, conversation: Uuid, ancestor_message: Uuid) -> Result<Uuid> {
        let tx = self.db.transaction()?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM conversations WHERE id=?1)",
            [conversation],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(Error::NotFound);
        }
        let state: Option<Option<String>> = tx
            .query_row(
                "SELECT (
                    SELECT r.state FROM runs r WHERE r.message_id = m.id
                    UNION ALL
                    SELECT cr.state FROM messages child
                    JOIN runs cr ON cr.message_id = child.id
                    WHERE child.conversation_id = m.conversation_id
                      AND child.parent_id = m.id
                      AND cr.state = 'running'
                    LIMIT 1
                 )
                 FROM messages m
                 WHERE m.conversation_id = ?1 AND m.id = ?2",
                params![conversation, ancestor_message],
                |row| row.get(0),
            )
            .optional()?;
        match state {
            None => return Err(Error::NotFound),
            Some(Some(s)) if s == "running" => return Err(Error::ActiveRun),
            Some(_) => {}
        }
        let branch_id = Uuid::new_v4();
        tx.execute(
            "INSERT INTO branches(id, conversation_id, ancestor_message_id) VALUES(?1, ?2, ?3)",
            params![branch_id, conversation, ancestor_message],
        )?;
        tx.commit()?;
        Ok(branch_id)
    }

    pub fn require_branch(&self, conversation: Uuid, branch: Uuid) -> Result<()> {
        let exists: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM branches WHERE conversation_id=?1 AND id=?2)",
            params![conversation, branch],
            |row| row.get(0),
        )?;
        if exists {
            Ok(())
        } else {
            Err(Error::NotFound)
        }
    }

    pub fn branches(&self, conversation: Uuid) -> Result<Vec<Branch>> {
        self.require_conversation(conversation)?;
        let mut stmt = self.db.prepare_cached(
            "SELECT
                b.id,
                b.conversation_id,
                b.ancestor_message_id,
                anc.ordinal,
                (b.id = b.conversation_id) AS is_root,
                (SELECT count(*) FROM messages m WHERE m.conversation_id = b.conversation_id AND m.branch_id = b.id) AS own_messages,
                coalesce(
                    (SELECT min(m.created_at) FROM messages m WHERE m.conversation_id = b.conversation_id AND m.branch_id = b.id),
                    anc.created_at,
                    c.created_at
                ) AS branch_created_at,
                (SELECT content FROM messages m WHERE m.conversation_id = b.conversation_id AND m.branch_id = b.id ORDER BY m.ordinal ASC LIMIT 1) AS first_content,
                anc.content AS ancestor_content
             FROM branches b
             JOIN conversations c ON c.id = b.conversation_id
             LEFT JOIN messages anc ON anc.conversation_id = b.conversation_id AND anc.id = b.ancestor_message_id
             WHERE b.conversation_id = ?1
             ORDER BY is_root DESC, branch_created_at ASC, coalesce(anc.ordinal, 0) ASC, b.id ASC",
        )?;
        let rows = stmt.query_map([conversation], |row| {
            let own_messages: i64 = row.get(5)?;
            let first_content: Option<String> = row.get(7)?;
            let ancestor_content: Option<String> = row.get(8)?;
            let preview_source = first_content.or(ancestor_content).unwrap_or_default();
            Ok(Branch {
                id: row.get(0)?,
                conversation_id: row.get(1)?,
                ancestor_message_id: row.get(2)?,
                ancestor_ordinal: row.get(3)?,
                is_root: row.get(4)?,
                own_messages: usize::try_from(own_messages).unwrap_or(0),
                created_at: row.get(6)?,
                preview: compact_preview(&preview_source),
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Delete a non-root branch and all descendant branches/messages/runs/provenance cleanly.
    pub fn delete_branch(&mut self, conversation: Uuid, branch: Uuid) -> Result<()> {
        if conversation == branch {
            return Err(Error::InvalidInput);
        }
        let tx = self.db.transaction()?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM branches WHERE conversation_id=?1 AND id=?2)",
            params![conversation, branch],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(Error::NotFound);
        }
        let victims: Vec<Uuid> = {
            let mut stmt = tx.prepare(
                "WITH RECURSIVE victim_branches(id) AS (
                    SELECT ?2
                    UNION ALL
                    SELECT b.id
                    FROM branches b
                    JOIN messages m ON m.conversation_id = b.conversation_id AND m.id = b.ancestor_message_id
                    JOIN victim_branches vb ON m.branch_id = vb.id
                    WHERE b.conversation_id = ?1
                )
                SELECT id FROM victim_branches",
            )?;
            let rows = stmt.query_map(params![conversation, branch], |row| row.get(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for &victim in &victims {
            let has_running: bool = tx.query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM messages m
                    JOIN runs r ON r.message_id = m.id
                    WHERE m.conversation_id = ?1 AND m.branch_id = ?2 AND r.state = 'running'
                )",
                params![conversation, victim],
                |row| row.get(0),
            )?;
            if has_running {
                return Err(Error::ActiveRun);
            }
        }
        for &victim in &victims {
            tx.execute(
                "DELETE FROM messages WHERE conversation_id = ?1 AND branch_id = ?2",
                params![conversation, victim],
            )?;
            tx.execute(
                "DELETE FROM branches WHERE conversation_id = ?1 AND id = ?2",
                params![conversation, victim],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}

fn compact_preview(text: &str) -> String {
    text.trim()
        .lines()
        .next()
        .unwrap_or("")
        .chars()
        .take(60)
        .collect()
}

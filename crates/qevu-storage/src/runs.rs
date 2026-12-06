//! [INPUT]: Conversation and run UUIDs, visible text deltas and their UTF-8 byte offsets.
//! [OUTPUT]: Atomic turn creation, committed partial output and exactly one terminal outcome.
//! [POS]: Run state belongs to the assistant message; history reads it from the same row.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::*;
use rusqlite::{params, OptionalExtension, Transaction};

impl Store {
    pub fn start_run(
        &mut self,
        conversation: Uuid,
        prompt: &str,
        model: &str,
    ) -> Result<StartedRun> {
        self.start_run_on_branch(conversation, conversation, prompt, model)
    }

    pub fn start_run_on_branch(
        &mut self,
        conversation: Uuid,
        branch: Uuid,
        prompt: &str,
        model: &str,
    ) -> Result<StartedRun> {
        validate_text(prompt, MAX_MESSAGE_BYTES)?;
        validate_text(model, 256)?;
        let tx = self.db.transaction()?;
        let now = now_ms()?;
        let active: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM runs WHERE state='running')",
            [],
            |row| row.get(0),
        )?;
        if active {
            return Err(Error::ActiveRun);
        }
        if tx.execute(
            "UPDATE conversations SET updated_at=max(updated_at,?2) WHERE id=?1",
            params![conversation, now],
        )? == 0
        {
            return Err(Error::NotFound);
        }
        let ancestor: Option<Uuid> = tx
            .query_row(
                "SELECT ancestor_message_id FROM branches WHERE conversation_id=?1 AND id=?2",
                params![conversation, branch],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(Error::NotFound)?;
        let branch_tip: Option<Uuid> = tx
            .query_row(
                "SELECT id FROM messages WHERE conversation_id=?1 AND branch_id=?2
                 ORDER BY ordinal DESC LIMIT 1",
                params![conversation, branch],
                |row| row.get(0),
            )
            .optional()?
            .or(ancestor);
        let max_ordinal: i64 = tx.query_row(
            "SELECT coalesce(max(ordinal), 0) FROM messages WHERE conversation_id=?1",
            [conversation],
            |row| row.get(0),
        )?;
        let run = StartedRun {
            id: Uuid::new_v4(),
            user_message_id: Uuid::new_v4(),
            assistant_message_id: Uuid::new_v4(),
        };
        if max_ordinal == 0 {
            let title: String = prompt
                .trim()
                .lines()
                .next()
                .unwrap_or("")
                .chars()
                .take(60)
                .collect();
            tx.execute(
                "UPDATE conversations SET title=?2 WHERE id=?1 AND title='New chat'",
                params![conversation, title],
            )?;
        }
        tx.execute(
            "INSERT INTO messages(id,conversation_id,branch_id,parent_id,ordinal,role,content,created_at)
             VALUES(?1,?2,?3,?4,?5+1,'user',?6,?7),(?8,?2,?3,?1,?5+2,'assistant','',?7)",
            params![
                run.user_message_id,
                conversation,
                branch,
                branch_tip,
                max_ordinal,
                prompt,
                now,
                run.assistant_message_id
            ],
        )?;
        tx.execute(
            "INSERT INTO runs(id,message_id,model_id,state,started_at)
             VALUES(?1,?2,?3,'running',?4)",
            params![run.id, run.assistant_message_id, model, now],
        )?;
        tx.commit()?;
        Ok(run)
    }

    pub fn append_partial(&mut self, run: Uuid, offset: usize, delta: &str) -> Result<usize> {
        if delta.is_empty() {
            return Err(Error::InvalidInput);
        }
        let tx = self.db.transaction()?;
        let length = write_delta(&tx, run, offset, delta)?;
        tx.commit()?;
        Ok(length)
    }

    /// Persist the last visible bytes, outcome and optional usage in one commit.
    pub fn finish_run(
        &mut self,
        run: Uuid,
        offset: usize,
        tail: &str,
        outcome: Outcome,
        tokens: Option<TokenCounts>,
    ) -> Result<()> {
        let (state, error) = match outcome {
            Outcome::Completed => ("completed", None),
            Outcome::Cancelled => ("cancelled", None),
            Outcome::Failed(Failure::Runtime) => ("failed", Some("runtime")),
            Outcome::Failed(Failure::ContextLimit) => ("failed", Some("context_limit")),
        };
        let tx = self.db.transaction()?;
        write_delta(&tx, run, offset, tail)?;
        let now = now_ms()?;
        tx.execute(
            "UPDATE runs SET state=?2,finished_at=max(started_at,?3),error_code=?4,
             input_tokens=?5,output_tokens=?6 WHERE id=?1 AND state='running'",
            params![
                run,
                state,
                now,
                error,
                tokens.map(|t| t.input),
                tokens.map(|t| t.output)
            ],
        )?;
        tx.execute(
            "UPDATE conversations SET updated_at=max(updated_at,?2) WHERE id=(
              SELECT conversation_id FROM messages JOIN runs ON message_id=messages.id
              WHERE runs.id=?1)",
            params![run, now],
        )?;
        tx.commit()?;
        Ok(())
    }
}

fn write_delta(tx: &Transaction<'_>, run: Uuid, offset: usize, delta: &str) -> Result<usize> {
    if delta.len() > MAX_DELTA_BYTES || delta.contains('\0') {
        return Err(Error::InvalidInput);
    }
    let (message, state, bytes): (Uuid, String, i64) = tx
        .query_row(
            "SELECT message_id,state,length(CAST(content AS BLOB))
             FROM runs JOIN messages ON messages.id=message_id WHERE runs.id=?1",
            [run],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?
        .ok_or(Error::NotFound)?;
    if state != "running" {
        return Err(Error::TerminalRun);
    }
    let bytes = usize::try_from(bytes).map_err(|_| Error::Storage)?;
    if bytes != offset {
        return Err(Error::StaleOffset);
    }
    let length = bytes.checked_add(delta.len()).ok_or(Error::InvalidInput)?;
    if length > MAX_MESSAGE_BYTES {
        return Err(Error::InvalidInput);
    }
    if !delta.is_empty() {
        tx.execute(
            "UPDATE messages SET content=content||?2 WHERE id=?1",
            params![message, delta],
        )?;
    }
    Ok(length)
}

//! [INPUT]: The host supplies explicit approval, a source conversation and message ordinals.
//! [OUTPUT]: Scoped facts, ranked lexical/recency candidates, contradiction checks and summaries.
//! [POS]: Store keeps generated summaries separate from evidence and gates persistence on consent.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::*;
use rusqlite::{params, OptionalExtension, Row};
use std::collections::HashSet;

pub struct MemoryFact {
    pub id: Uuid,
    pub text: String,
    pub source_conversation_id: Uuid,
    pub source_ordinal: i64,
    pub approved_at: i64,
    pub updated_at: i64,
}

pub struct StoredSummary {
    pub text: String,
    pub first_ordinal: i64,
    pub last_ordinal: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MemoryContradiction {
    pub older_id: Uuid,
    pub newer_id: Uuid,
    pub reason: &'static str,
}

fn fact(row: &Row<'_>) -> rusqlite::Result<MemoryFact> {
    Ok(MemoryFact {
        id: row.get(0)?,
        text: row.get(1)?,
        source_conversation_id: row.get(2)?,
        source_ordinal: row.get(3)?,
        approved_at: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

fn strip_reasoning_tag(input: &str, tag: &str) -> String {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    loop {
        let lower = rest.to_ascii_lowercase();
        let Some(start) = lower.find(&open) else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..start]);
        let after_open = &rest[start + open.len()..];
        let after_lower = &lower[start + open.len()..];
        if let Some(end) = after_lower.find(&close) {
            rest = &after_open[end + close.len()..];
        } else {
            break;
        }
    }
    out
}

/// Removes hidden reasoning blocks (`<think>`, `<thought>`, `<reasoning>`) before storage.
pub fn strip_hidden_reasoning(text: &str) -> String {
    let mut cleaned = text.to_owned();
    for tag in ["think", "thought", "reasoning"] {
        cleaned = strip_reasoning_tag(&cleaned, tag);
    }
    cleaned.trim().to_owned()
}

pub(crate) fn contains_hidden_reasoning(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "<think>",
        "</think>",
        "<thought>",
        "</thought>",
        "<reasoning>",
        "</reasoning>",
    ]
    .iter()
    .any(|tag| lower.contains(tag))
}

pub(crate) fn contains_credential_pattern(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if lower.contains("-----begin ") && lower.contains("private key-----") {
        return true;
    }
    for prefix in ["sk-", "ghp_", "gho_", "github_pat_"] {
        if let Some(pos) = lower.find(prefix) {
            let tail = &text[pos + prefix.len()..];
            let token_len = tail
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
                .count();
            if token_len >= 16 {
                return true;
            }
        }
    }
    if let Some(pos) = text.find("AKIA") {
        let tail = &text[pos + 4..];
        if tail
            .bytes()
            .take(16)
            .filter(|b| b.is_ascii_alphanumeric())
            .count()
            == 16
        {
            return true;
        }
    }
    for key in [
        "password=",
        "password:",
        "api_key=",
        "api_key:",
        "secret_key=",
        "bearer ",
    ] {
        if let Some(pos) = lower.find(key) {
            let rest = text[pos + key.len()..].trim_start();
            let token_len = rest
                .bytes()
                .take_while(|b| !b.is_ascii_whitespace())
                .count();
            if (key == "bearer " && token_len >= 16) || (key != "bearer " && token_len >= 4) {
                return true;
            }
        }
    }
    false
}

fn validate_fact_text(text: &str) -> Result<()> {
    validate_text(text, 4096)?;
    if contains_hidden_reasoning(text) || contains_credential_pattern(text) {
        return Err(Error::InvalidInput);
    }
    Ok(())
}

fn is_stop_word(word: &str) -> bool {
    matches!(
        word,
        "a" | "an"
            | "the"
            | "is"
            | "are"
            | "was"
            | "were"
            | "be"
            | "been"
            | "do"
            | "does"
            | "did"
            | "i"
            | "my"
            | "me"
            | "we"
            | "our"
            | "you"
            | "your"
            | "to"
            | "in"
            | "on"
            | "at"
            | "of"
            | "for"
            | "and"
            | "or"
            | "with"
            | "from"
            | "that"
            | "this"
            | "what"
            | "where"
            | "when"
            | "who"
            | "which"
            | "how"
            | "it"
            | "its"
            | "user"
            | "assistant"
    )
}

fn fts_query_terms(query: &str) -> Vec<String> {
    let prefix: String = query.chars().take(1024).collect();
    let raw: Vec<String> = prefix
        .split(|c: char| !c.is_alphanumeric())
        .filter(|term| !term.is_empty())
        .map(str::to_lowercase)
        .collect();
    if raw.is_empty() {
        return Vec::new();
    }
    let filtered: Vec<String> = raw
        .iter()
        .filter(|term| !is_stop_word(term))
        .cloned()
        .collect();
    let source = if filtered.is_empty() { raw } else { filtered };
    let mut seen = HashSet::new();
    let mut clauses = Vec::new();
    for term in source {
        if !seen.insert(term.clone()) {
            continue;
        }
        let stem = ["ing", "es", "ed", "s"]
            .iter()
            .find_map(|suffix| term.strip_suffix(suffix).filter(|s| s.chars().count() >= 3));
        if let Some(stem) = stem {
            clauses.push(format!("\"{stem}\"*"));
        } else if term.chars().count() >= 4 {
            clauses.push(format!("\"{term}\"*"));
        } else {
            clauses.push(format!("\"{term}\""));
        }
        if clauses.len() >= 24 {
            break;
        }
    }
    clauses
}

fn is_negation_token(token: &str) -> bool {
    matches!(
        token,
        "no" | "not"
            | "never"
            | "none"
            | "dont"
            | "don't"
            | "doesnt"
            | "doesn't"
            | "didnt"
            | "didn't"
            | "isnt"
            | "isn't"
            | "arent"
            | "aren't"
            | "wont"
            | "won't"
            | "cant"
            | "can't"
            | "dislike"
            | "dislikes"
            | "hate"
            | "hates"
            | "avoid"
            | "avoids"
            | "stopped"
            | "quit"
            | "disabled"
            | "false"
    )
}

fn normalize_tokens(text: &str) -> (Vec<String>, bool) {
    let mut has_negation = false;
    let mut tokens = Vec::new();
    for raw in text
        .split(|c: char| !c.is_alphanumeric() && c != '\'')
        .filter(|s| !s.is_empty())
    {
        let lower = raw.to_ascii_lowercase();
        if is_negation_token(&lower) {
            has_negation = true;
            continue;
        }
        let clean = lower.trim_matches('\'');
        if !clean.is_empty() && !is_stop_word(clean) {
            let normalized = if clean.len() >= 4 && clean.ends_with('s') && !clean.ends_with("ss") {
                &clean[..clean.len() - 1]
            } else {
                clean
            };
            tokens.push(normalized.to_owned());
        }
    }
    (tokens, has_negation)
}

fn split_predicate(text: &str) -> Option<(String, String)> {
    let lower = text.trim().to_ascii_lowercase();
    for marker in [
        " lives in ",
        " based in ",
        " located in ",
        " works at ",
        " works on ",
        " prefers ",
        " uses ",
        " is ",
        " = ",
        ": ",
    ] {
        if let Some(pos) = lower.find(marker) {
            let subject = lower[..pos + marker.len()].trim().to_owned();
            let value = lower[pos + marker.len()..].trim().to_owned();
            if !subject.is_empty() && !value.is_empty() {
                return Some((subject, value));
            }
        }
    }
    None
}

fn has_antonym_pair(a: &[String], b: &[String]) -> bool {
    const PAIRS: &[(&str, &str)] = &[
        ("enabled", "disabled"),
        ("enable", "disable"),
        ("allow", "deny"),
        ("allowed", "denied"),
        ("likes", "dislikes"),
        ("like", "dislike"),
        ("dark", "light"),
        ("tabs", "spaces"),
        ("true", "false"),
        ("yes", "no"),
    ];
    PAIRS.iter().any(|(x, y)| {
        (a.iter().any(|t| t == x) && b.iter().any(|t| t == y))
            || (a.iter().any(|t| t == y) && b.iter().any(|t| t == x))
    })
}

/// Detects potentially contradictory pairs among saved facts, ordered `(older_id, newer_id)`.
pub fn detect_contradictions(facts: &[MemoryFact]) -> Vec<MemoryContradiction> {
    let mut contradictions = Vec::new();
    for (i, left) in facts.iter().enumerate() {
        for right in &facts[i + 1..] {
            let (left_tokens, left_neg) = normalize_tokens(&left.text);
            let (right_tokens, right_neg) = normalize_tokens(&right.text);
            let left_set: HashSet<&str> = left_tokens.iter().map(String::as_str).collect();
            let right_set: HashSet<&str> = right_tokens.iter().map(String::as_str).collect();
            let overlap = left_set.intersection(&right_set).count();
            let min_len = left_set.len().min(right_set.len());

            let reason = if left_neg != right_neg
                && overlap >= 2.min(min_len.max(1))
                && overlap * 2 >= min_len.max(1)
            {
                Some("polarity conflict")
            } else if has_antonym_pair(&left_tokens, &right_tokens) && overlap >= 1 {
                Some("opposing value")
            } else if let (Some((ls, lv)), Some((rs, rv))) =
                (split_predicate(&left.text), split_predicate(&right.text))
            {
                if ls == rs && lv != rv {
                    let (lv_toks, _) = normalize_tokens(&lv);
                    let (rv_toks, _) = normalize_tokens(&rv);
                    let lv_set: HashSet<&str> = lv_toks.iter().map(String::as_str).collect();
                    let rv_set: HashSet<&str> = rv_toks.iter().map(String::as_str).collect();
                    if lv_set.is_disjoint(&rv_set) {
                        Some("conflicting value")
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            };

            if let Some(reason) = reason {
                let left_key = (left.updated_at, left.approved_at, left.source_ordinal);
                let right_key = (right.updated_at, right.approved_at, right.source_ordinal);
                let (older_id, newer_id) = if left_key <= right_key {
                    (left.id, right.id)
                } else {
                    (right.id, left.id)
                };
                contradictions.push(MemoryContradiction {
                    older_id,
                    newer_id,
                    reason,
                });
            }
        }
    }
    contradictions
}

impl Store {
    pub fn memory_enabled(&self) -> Result<bool> {
        if self.temporary {
            return Ok(false);
        }
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM settings WHERE key='personal_memory' AND value='on')",
            [],
            |r| r.get(0),
        )?)
    }

    pub fn set_memory_enabled(&mut self, enabled: bool) -> Result<()> {
        if self.temporary {
            return if enabled {
                Err(Error::InvalidInput)
            } else {
                Ok(())
            };
        }
        self.db.execute(
            "INSERT INTO settings(key,value) VALUES('personal_memory',?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [if enabled { "on" } else { "off" }],
        )?;
        Ok(())
    }

    fn require_memory(&self) -> Result<()> {
        if self.memory_enabled()? {
            Ok(())
        } else {
            Err(Error::InvalidInput)
        }
    }

    fn memory_scope(&self, conversation: Uuid) -> Result<Option<Uuid>> {
        self.db
            .query_row(
                "SELECT project_id FROM conversations WHERE id=?1",
                [conversation],
                |r| r.get(0),
            )
            .optional()?
            .ok_or(Error::NotFound)
    }

    /// Inspection remains available after opt-out so the user can find and delete saved facts.
    pub fn memory_list(
        &self,
        conversation: Uuid,
        after: Option<Uuid>,
        limit: u32,
    ) -> Result<Vec<MemoryFact>> {
        validate_page(limit)?;
        let project = self.memory_scope(conversation)?;
        if self.temporary {
            return Ok(Vec::new());
        }
        let mut stmt = self.db.prepare_cached(
            "SELECT id,text,source_conversation_id,source_ordinal,approved_at,updated_at
             FROM memory_facts
             WHERE project_id IS ?1 AND (?2 IS NULL OR id>?2)
             ORDER BY id LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![project, after, limit], fact)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The caller supplies the fact text after the user's explicit approval.
    pub fn memory_add(
        &mut self,
        source_conversation_id: Uuid,
        source_ordinal: i64,
        text: &str,
    ) -> Result<MemoryFact> {
        self.require_memory()?;
        validate_fact_text(text)?;
        if source_ordinal < 1 {
            return Err(Error::InvalidInput);
        }
        let id = Uuid::new_v4();
        let now = now_ms()?;
        if self.db.execute(
            "INSERT INTO memory_facts(id,text,source_conversation_id,source_ordinal,project_id,
                                      approved_at,updated_at)
             SELECT ?1,?2,c.id,m.ordinal,c.project_id,?5,?5 FROM conversations c
             JOIN messages m ON m.conversation_id=c.id WHERE c.id=?3 AND m.ordinal=?4",
            params![id, text, source_conversation_id, source_ordinal, now],
        )? == 0
        {
            return Err(Error::NotFound);
        }
        Ok(MemoryFact {
            id,
            text: text.to_owned(),
            source_conversation_id,
            source_ordinal,
            approved_at: now,
            updated_at: now,
        })
    }

    pub fn memory_edit(&mut self, conversation: Uuid, id: Uuid, text: &str) -> Result<MemoryFact> {
        self.require_memory()?;
        validate_fact_text(text)?;
        let project = self.memory_scope(conversation)?;
        let tx = self.db.transaction()?;
        let old_text: Option<String> = tx
            .query_row(
                "SELECT text FROM memory_facts WHERE id=?1 AND project_id IS ?2",
                params![id, project],
                |r| r.get(0),
            )
            .optional()?;
        let Some(old_text) = old_text else {
            return Err(Error::NotFound);
        };
        let updated = tx.query_row(
            "UPDATE memory_facts SET text=?3,updated_at=max(updated_at,?4)
                 WHERE id=?1 AND project_id IS ?2
                 RETURNING id,text,source_conversation_id,source_ordinal,approved_at,updated_at",
            params![id, project, text, now_ms()?],
            fact,
        )?;
        tx.execute(
            "DELETE FROM conversation_summaries
             WHERE conversation_id IN (SELECT id FROM conversations WHERE project_id IS ?1)
               AND instr(lower(text), lower(?2)) > 0",
            params![project, old_text],
        )?;
        tx.commit()?;
        Ok(updated)
    }

    pub fn memory_delete(&mut self, conversation: Uuid, id: Uuid) -> Result<()> {
        let project = self.memory_scope(conversation)?;
        if self.temporary {
            return Err(Error::NotFound);
        }
        let tx = self.db.transaction()?;
        let deleted_text: Option<String> = tx
            .query_row(
                "DELETE FROM memory_facts WHERE id=?1 AND project_id IS ?2 RETURNING text",
                params![id, project],
                |r| r.get(0),
            )
            .optional()?;
        let Some(deleted_text) = deleted_text else {
            return Err(Error::NotFound);
        };
        tx.execute(
            "DELETE FROM conversation_summaries
             WHERE conversation_id IN (SELECT id FROM conversations WHERE project_id IS ?1)
               AND instr(lower(text), lower(?2)) > 0",
            params![project, deleted_text],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Clears saved facts and derived summaries within the conversation's project scope,
    /// or all saved facts and summaries when `conversation` is `None`.
    pub fn memory_clear(&mut self, conversation: Option<Uuid>) -> Result<()> {
        if let Some(id) = conversation {
            let project = self.memory_scope(id)?;
            if self.temporary {
                return Ok(());
            }
            let tx = self.db.transaction()?;
            tx.execute("DELETE FROM memory_facts WHERE project_id IS ?1", [project])?;
            tx.execute(
                "DELETE FROM conversation_summaries
                 WHERE conversation_id IN (SELECT id FROM conversations WHERE project_id IS ?1)",
                [project],
            )?;
            tx.commit()?;
        } else {
            if self.temporary {
                return Ok(());
            }
            let tx = self.db.transaction()?;
            tx.execute("DELETE FROM memory_facts", [])?;
            tx.execute("DELETE FROM conversation_summaries", [])?;
            tx.commit()?;
        }
        Ok(())
    }

    /// Retrieves scoped approved facts ranked by combined FTS5 lexical relevance and recency.
    pub fn memory_candidates(
        &self,
        conversation: Uuid,
        query: &str,
        limit: u32,
    ) -> Result<Vec<MemoryFact>> {
        validate_page(limit)?;
        if !self.memory_enabled()? {
            return Ok(Vec::new());
        }
        let project = self.memory_scope(conversation)?;
        let terms = fts_query_terms(query);
        if terms.is_empty() {
            return Ok(Vec::new());
        }
        struct ScoredCandidate {
            fact: MemoryFact,
            search_row: i64,
            relevance: f64,
        }
        let mut stmt = self.db.prepare_cached(
            "SELECT f.id,f.text,f.source_conversation_id,f.source_ordinal,f.approved_at,f.updated_at,
                    f.search_row,s.rank
             FROM memory_search(?1) s
             JOIN memory_facts f ON f.search_row=s.rowid
             WHERE f.project_id IS ?2
             ORDER BY s.rank, f.updated_at DESC, f.search_row DESC
             LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![terms.join(" OR "), project, MAX_PAGE], |row| {
            let rank: f64 = row.get(7)?;
            Ok(ScoredCandidate {
                fact: fact(row)?,
                search_row: row.get(6)?,
                relevance: (-rank).max(0.0),
            })
        })?;
        let mut candidates = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        if candidates.is_empty() {
            return Ok(Vec::new());
        }
        let max_rel = candidates
            .iter()
            .map(|c| c.relevance)
            .fold(0.0_f64, f64::max);
        let min_updated = candidates
            .iter()
            .map(|c| c.fact.updated_at)
            .min()
            .unwrap_or(0);
        let max_updated = candidates
            .iter()
            .map(|c| c.fact.updated_at)
            .max()
            .unwrap_or(0);
        let min_row = candidates.iter().map(|c| c.search_row).min().unwrap_or(0);
        let max_row = candidates.iter().map(|c| c.search_row).max().unwrap_or(0);

        candidates.sort_by(|a, b| {
            let score = |c: &ScoredCandidate| -> f64 {
                let rel_norm = if max_rel > 0.0 {
                    c.relevance / max_rel
                } else {
                    0.0
                };
                let recency = if max_updated > min_updated {
                    (c.fact.updated_at - min_updated) as f64 / (max_updated - min_updated) as f64
                } else if max_row > min_row {
                    (c.search_row - min_row) as f64 / (max_row - min_row) as f64
                } else {
                    1.0
                };
                0.70 * rel_norm + 0.30 * recency
            };
            score(b)
                .total_cmp(&score(a))
                .then_with(|| b.fact.updated_at.cmp(&a.fact.updated_at))
                .then_with(|| b.search_row.cmp(&a.search_row))
                .then_with(|| b.fact.id.cmp(&a.fact.id))
        });
        candidates.truncate(limit as usize);
        Ok(candidates.into_iter().map(|c| c.fact).collect())
    }

    /// Save a summary generated solely from every message in this inclusive ordinal interval.
    /// A running assistant message is still mutable and cannot be included.
    pub fn summary_save(
        &mut self,
        conversation: Uuid,
        first_ordinal: i64,
        last_ordinal: i64,
        text: &str,
    ) -> Result<()> {
        self.require_memory()?;
        validate_text(text, 16 * 1024)?;
        if contains_hidden_reasoning(text) {
            return Err(Error::InvalidInput);
        }
        if first_ordinal < 1 || last_ordinal < first_ordinal {
            return Err(Error::InvalidInput);
        }
        if self.db.execute(
            "INSERT INTO conversation_summaries(conversation_id,first_ordinal,last_ordinal,text,created_at)
             SELECT ?1,?2,?3,?4,?5 WHERE (
                 SELECT count(*) FROM messages m LEFT JOIN runs r ON r.message_id=m.id
                 WHERE m.conversation_id=?1 AND m.ordinal BETWEEN ?2 AND ?3
                   AND (m.role='user' OR r.state!='running')
             )=?3-?2+1
             ON CONFLICT(conversation_id) DO UPDATE SET first_ordinal=excluded.first_ordinal,
                 last_ordinal=excluded.last_ordinal,text=excluded.text,created_at=excluded.created_at",
            params![conversation, first_ordinal, last_ordinal, text, now_ms()?],
        )? == 0
        {
            return Err(Error::InvalidInput);
        }
        Ok(())
    }

    pub fn summary_load(&self, conversation: Uuid) -> Result<Option<StoredSummary>> {
        if !self.memory_enabled()? {
            return Ok(None);
        }
        Ok(self
            .db
            .query_row(
                "SELECT text,first_ordinal,last_ordinal FROM conversation_summaries WHERE conversation_id=?1",
                [conversation],
                |r| {
                    Ok(StoredSummary {
                        text: r.get(0)?,
                        first_ordinal: r.get(1)?,
                        last_ordinal: r.get(2)?,
                    })
                },
            )
            .optional()?)
    }
}

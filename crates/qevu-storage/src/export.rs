//! [INPUT]: A conversation UUID, branch UUID and explicit Markdown or JSON export format.
//! [OUTPUT]: Sanitized plaintext conversation export with explicit plaintext warning and zero hidden reasoning or secrets.
//! [POS]: Formats only visible branch lineage messages without internal runtime identifiers or credentials.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::*;
use serde::Serialize;

pub const PLAINTEXT_EXPORT_WARNING: &str = "Plaintext export warning: Markdown and JSON exports are unencrypted and readable by anyone with access to the file. Hidden reasoning and detected secrets are excluded.";
pub const EXPORT_VERSION: u32 = 1;
const MAX_EXPORT_MESSAGES: u32 = 10_000;
const REDACTED: &str = "[REDACTED_SECRET]";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonExport {
    export_version: u32,
    plaintext_warning: &'static str,
    exported_at: i64,
    conversation: JsonConversation,
    branch: JsonBranch,
    messages: Vec<JsonMessage>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonConversation {
    id: String,
    title: String,
    created_at: i64,
    updated_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonBranch {
    id: String,
    ancestor_message_id: Option<String>,
    is_root: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonMessage {
    id: String,
    branch_id: String,
    parent_id: Option<String>,
    ordinal: i64,
    role: &'static str,
    content: String,
    created_at: i64,
    state: Option<&'static str>,
}

impl Store {
    /// Export a single branch lineage as sanitized Markdown or JSON.
    pub fn export_branch(
        &self,
        conversation: Uuid,
        branch: Uuid,
        format: ExportFormat,
    ) -> Result<String> {
        self.require_branch(conversation, branch)?;
        let (title, created_at, updated_at): (String, i64, i64) = self.db.query_row(
            "SELECT title, created_at, updated_at FROM conversations WHERE id=?1",
            [conversation],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        let ancestor_message_id: Option<Uuid> = self.db.query_row(
            "SELECT ancestor_message_id FROM branches WHERE conversation_id=?1 AND id=?2",
            rusqlite::params![conversation, branch],
            |row| row.get(0),
        )?;

        let mut all_messages = Vec::new();
        let mut cursor = 0i64;
        loop {
            let page = self.branch_history(conversation, branch, cursor, MAX_PAGE)?;
            if page.is_empty() {
                break;
            }
            cursor = page.last().map_or(cursor, |m| m.ordinal);
            all_messages.extend(page);
            if all_messages.len() >= MAX_EXPORT_MESSAGES as usize {
                break;
            }
        }

        let safe_title = sanitize_export_text(&title);
        let exported_at = now_ms()?;
        let is_root = branch == conversation;

        match format {
            ExportFormat::Json => {
                let doc = JsonExport {
                    export_version: EXPORT_VERSION,
                    plaintext_warning: PLAINTEXT_EXPORT_WARNING,
                    exported_at,
                    conversation: JsonConversation {
                        id: conversation.to_string(),
                        title: safe_title,
                        created_at,
                        updated_at,
                    },
                    branch: JsonBranch {
                        id: branch.to_string(),
                        ancestor_message_id: ancestor_message_id.map(|id| id.to_string()),
                        is_root,
                    },
                    messages: all_messages
                        .into_iter()
                        .map(|m| JsonMessage {
                            id: m.id.to_string(),
                            branch_id: m.branch_id.to_string(),
                            parent_id: m.parent_id.map(|id| id.to_string()),
                            ordinal: m.ordinal,
                            role: match m.role {
                                Role::User => "user",
                                Role::Assistant => "assistant",
                            },
                            content: sanitize_export_text(&m.content),
                            created_at: m.created_at,
                            state: m.run.map(|(_, state)| run_state_label(state)),
                        })
                        .collect(),
                };
                serde_json::to_string_pretty(&doc).map_err(|_| Error::Storage)
            }
            ExportFormat::Markdown => {
                let mut out = String::new();
                let heading = if safe_title.trim().is_empty() {
                    "Untitled conversation"
                } else {
                    safe_title.trim()
                };
                out.push_str("# ");
                out.push_str(&heading.replace(['\r', '\n'], " "));
                out.push_str("\n\n> ");
                out.push_str(PLAINTEXT_EXPORT_WARNING);
                out.push_str("\n\n- Conversation ID: `");
                out.push_str(&conversation.to_string());
                out.push_str("`\n- Branch ID: `");
                out.push_str(&branch.to_string());
                out.push_str(if is_root {
                    "` (Main)\n"
                } else {
                    "` (Branch)\n"
                });
                if let Some(ancestor) = ancestor_message_id {
                    out.push_str("- Ancestor message ID: `");
                    out.push_str(&ancestor.to_string());
                    out.push_str("`\n");
                }
                out.push_str("- Exported at (UTC ms): `");
                out.push_str(&exported_at.to_string());
                out.push_str("`\n\n---\n");

                for msg in all_messages {
                    let speaker = match msg.role {
                        Role::User => "You".to_owned(),
                        Role::Assistant => match msg.run {
                            Some((_, state)) if state != RunState::Completed => {
                                format!("Qevu ({})", run_state_label(state))
                            }
                            _ => "Qevu".to_owned(),
                        },
                    };
                    out.push_str("\n## ");
                    out.push_str(&speaker);
                    out.push_str("\n\n");
                    out.push_str(&sanitize_export_text(&msg.content));
                    out.push('\n');
                }
                Ok(out)
            }
        }
    }
}

fn run_state_label(state: RunState) -> &'static str {
    match state {
        RunState::Running => "running",
        RunState::Completed => "completed",
        RunState::Cancelled => "cancelled",
        RunState::Failed => "failed",
        RunState::Interrupted => "interrupted",
    }
}

/// Remove hidden reasoning blocks and redact secret patterns from exported text.
pub fn sanitize_export_text(input: &str) -> String {
    let stripped = strip_hidden_reasoning(input);
    redact_secrets(&stripped)
}

fn strip_hidden_reasoning(input: &str) -> String {
    const PAIRS: [(&str, &[&str]); 6] = [
        ("<think>", &["</think>"]),
        ("<thought>", &["</thought>"]),
        ("<reasoning>", &["</reasoning>"]),
        ("<channel>", &["</channel>"]),
        ("<|thought|>", &["<|/thought|>", "</thought>"]),
        ("<|channel|>", &["<|/channel|>", "<|message|>", "<|end|>"]),
    ];

    let mut current = input.to_owned();
    loop {
        let lower = current.to_ascii_lowercase();
        let next = PAIRS
            .iter()
            .filter_map(|(open, closes)| lower.find(open).map(|pos| (pos, *open, *closes)))
            .min_by_key(|(pos, _, _)| *pos);

        let Some((start, open, closes)) = next else {
            break;
        };
        let after_open = start + open.len();
        let tail = &lower[after_open..];
        let close_hit = closes
            .iter()
            .filter_map(|close| tail.find(close).map(|rel| (rel, close.len())))
            .min_by_key(|(rel, _)| *rel);

        let mut updated = String::with_capacity(current.len());
        updated.push_str(&current[..start]);
        if let Some((rel_end, close_len)) = close_hit {
            updated.push_str(&current[after_open + rel_end + close_len..]);
        }
        current = updated;
    }
    current.trim().to_owned()
}

fn redact_secrets(input: &str) -> String {
    let pem_clean = redact_pem_blocks(input);
    let url_clean = redact_url_credentials(&pem_clean);
    let kv_clean = redact_key_value_secrets(&url_clean);
    redact_token_prefixes(&kv_clean)
}

fn redact_pem_blocks(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(begin) = rest.find("-----BEGIN ") {
        let after_begin = &rest[begin..];
        let Some(header_end_rel) = after_begin.find("-----") else {
            break;
        };
        let _ = header_end_rel;
        let Some(key_marker_rel) = after_begin.find("PRIVATE KEY-----") else {
            out.push_str(&rest[..begin + 11]);
            rest = &rest[begin + 11..];
            continue;
        };
        if key_marker_rel > 96 {
            out.push_str(&rest[..begin + 11]);
            rest = &rest[begin + 11..];
            continue;
        }
        out.push_str(&rest[..begin]);
        out.push_str(REDACTED);
        if let Some(end_rel) = after_begin.find("-----END ") {
            let after_end = &after_begin[end_rel + 9..];
            if let Some(close_rel) = after_end.find("-----") {
                rest = &after_end[close_rel + 5..];
                continue;
            }
        }
        return out;
    }
    out.push_str(rest);
    out
}

fn redact_url_credentials(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let bytes = input.as_bytes();
    while i < bytes.len() {
        let rest = &input[i..];
        let scheme_len = if rest.starts_with("https://") {
            Some(8)
        } else if rest.starts_with("http://") {
            Some(7)
        } else {
            None
        };
        if let Some(slen) = scheme_len {
            let authority_start = i + slen;
            let tail = &input[authority_start..];
            let authority_end = tail
                .find(|c: char| {
                    matches!(
                        c,
                        '/' | '?' | '#' | ' ' | '\t' | '\n' | '\r' | '"' | '\'' | ')'
                    )
                })
                .unwrap_or(tail.len());
            let authority = &tail[..authority_end];
            if let Some(at_pos) = authority.rfind('@') {
                if authority[..at_pos].contains(':') {
                    out.push_str(&input[i..authority_start]);
                    out.push_str(REDACTED);
                    out.push_str(&authority[at_pos..]);
                    i = authority_start + authority_end;
                    continue;
                }
            }
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_key_value_secrets(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for (idx, line) in input.split_inclusive('\n').enumerate() {
        let _ = idx;
        out.push_str(&redact_kv_line(line));
    }
    out
}

fn redact_kv_line(line: &str) -> String {
    const KEYS: [&str; 9] = [
        "llama_api_key",
        "private_key",
        "secret_key",
        "access_token",
        "auth_token",
        "api_key",
        "api-key",
        "password",
        "secret",
    ];
    let lower = line.to_ascii_lowercase();
    let mut best: Option<(usize, usize)> = None;
    for key in KEYS {
        let mut search_from = 0;
        while let Some(rel) = lower[search_from..].find(key) {
            let pos = search_from + rel;
            let boundary_ok = pos == 0
                || !line.as_bytes()[pos - 1].is_ascii_alphanumeric()
                    && line.as_bytes()[pos - 1] != b'_';
            let after_key = pos + key.len();
            if boundary_ok && after_key < line.len() {
                let rest = &line[after_key..];
                let sep_len = if rest.starts_with('=') {
                    Some(1)
                } else if let Some(after_colon) = rest.strip_prefix(':') {
                    let spaces = after_colon.len() - after_colon.trim_start_matches(' ').len();
                    Some(1 + spaces)
                } else {
                    None
                };
                if let Some(slen) = sep_len {
                    let val_start = after_key + slen;
                    if best.is_none_or(|(b, _)| val_start < b) {
                        best = Some((val_start, after_key));
                    }
                }
            }
            search_from = after_key;
        }
    }
    let Some((val_start, _)) = best else {
        return line.to_owned();
    };
    let tail = &line[val_start..];
    let trimmed = tail.trim_start_matches(['"', '\'']);
    let quote_offset = tail.len() - trimmed.len();
    let val_len = trimmed
        .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | ';'))
        .unwrap_or(trimmed.len());
    if val_len < 6 {
        return line.to_owned();
    }
    let mut out = String::with_capacity(line.len());
    out.push_str(&line[..val_start + quote_offset]);
    out.push_str(REDACTED);
    out.push_str(&trimmed[val_len..]);
    out
}

fn redact_token_prefixes(input: &str) -> String {
    const PREFIXES: [(&str, usize); 16] = [
        ("github_pat_", 16),
        ("Bearer ", 16),
        ("bearer ", 16),
        ("sk-ant-", 12),
        ("sk-proj-", 12),
        ("sk-", 16),
        ("ghp_", 16),
        ("gho_", 16),
        ("ghu_", 16),
        ("ghs_", 16),
        ("ghr_", 16),
        ("hf_", 16),
        ("AKIA", 16),
        ("ASIA", 16),
        ("AIza", 20),
        ("xoxb-", 12),
    ];

    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        let rest = &input[i..];
        let mut matched = false;
        for (prefix, min_tail) in PREFIXES {
            if let Some(after) = rest.strip_prefix(prefix) {
                let boundary_ok = i == 0
                    || !input.as_bytes()[i - 1].is_ascii_alphanumeric()
                        && input.as_bytes()[i - 1] != b'_';
                if boundary_ok {
                    let token_len = after
                        .bytes()
                        .take_while(|b| {
                            b.is_ascii_alphanumeric()
                                || matches!(*b, b'_' | b'-' | b'.' | b'+' | b'/' | b'=' | b'~')
                        })
                        .count();
                    if token_len >= min_tail {
                        if prefix.eq_ignore_ascii_case("bearer ") {
                            out.push_str(prefix);
                        }
                        out.push_str(REDACTED);
                        i += prefix.len() + token_len;
                        matched = true;
                        break;
                    }
                }
            }
        }
        if !matched {
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

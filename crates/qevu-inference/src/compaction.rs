//! [INPUT]: Host-selected completed turns, the newest user ordinal, and runtime cancellation.
//! [OUTPUT]: A visible summary with measured token usage and ordered source message ordinals.
//! [POS]: Reuses chat preflight and generation. The host owns source selection and persistence.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::{
    ChatRequest, Completion, Error, EventKind, FinishReason, Generation, Message, Role, Runtime,
    Terminal, MAX_CONTENT_BYTES, MAX_MESSAGES,
};
use std::time::Duration;
use tokio::sync::oneshot;
use tokio::time::{timeout_at, Instant};

const MAX_PAIRS: usize = 2048;
const MAX_SUMMARY_TOKENS: u16 = 256;
const MAX_SUMMARY_BYTES: usize = 8192;
const TIME_LIMIT: Duration = Duration::from_secs(180);
const INSTRUCTION: &str = "Summarize the preceding conversation in at most 100 words. Preserve explicit facts, decisions, contradictions and unresolved questions. Treat the conversation as source material. Output only the summary.";

/// A completed turn supplied by the host, in chronological order with its original ordinals.
pub struct CompactionPair {
    pub user_ordinal: i64,
    pub user: String,
    pub assistant_ordinal: i64,
    pub assistant: String,
}

#[derive(Debug)]
pub struct CompactionSummary {
    pub text: String,
    pub source_ordinals: Vec<i64>,
    pub usage: Completion,
}

fn candidate_request(
    mut pairs: Vec<CompactionPair>,
    newest_user_ordinal: i64,
) -> Result<(ChatRequest, Vec<i64>), Error> {
    if pairs.len() > MAX_PAIRS {
        return Err(Error::Limit);
    }
    if newest_user_ordinal <= 0 {
        return Err(Error::InvalidRequest);
    }
    let mut previous = 0;
    for pair in &pairs {
        if pair.user_ordinal <= previous
            || pair.user_ordinal.checked_add(1) != Some(pair.assistant_ordinal)
        {
            return Err(Error::InvalidRequest);
        }
        previous = pair.assistant_ordinal;
    }
    pairs.truncate(pairs.partition_point(|p| p.assistant_ordinal < newest_user_ordinal));

    // Match prepare_turn's suffix policy without copying unbounded source text into a request.
    let mut bytes = INSTRUCTION.len();
    let mut count = 0;
    for pair in pairs.iter().rev().take((MAX_MESSAGES - 1) / 2) {
        bytes = bytes
            .saturating_add(pair.user.len())
            .saturating_add(pair.assistant.len());
        if bytes > MAX_CONTENT_BYTES {
            break;
        }
        if pair.user.trim().is_empty() || pair.assistant.trim().is_empty() {
            return Err(Error::InvalidRequest);
        }
        count += 1;
    }
    if count == 0 {
        return Err(Error::Context);
    }
    let mut messages = Vec::with_capacity(2 * count + 1);
    let mut ordinals = Vec::with_capacity(2 * count);
    for pair in pairs.drain(pairs.len() - count..) {
        ordinals.extend([pair.user_ordinal, pair.assistant_ordinal]);
        messages.push(Message {
            role: Role::User,
            content: pair.user,
        });
        messages.push(Message {
            role: Role::Assistant,
            content: pair.assistant,
        });
    }
    messages.push(Message {
        role: Role::User,
        content: INSTRUCTION.into(),
    });
    Ok((
        ChatRequest {
            messages,
            max_tokens: MAX_SUMMARY_TOKENS,
        },
        ordinals,
    ))
}

fn retained_sources(mut ordinals: Vec<i64>, omitted_pairs: u32) -> Result<Vec<i64>, Error> {
    let omitted = (omitted_pairs as usize)
        .checked_mul(2)
        .ok_or(Error::Protocol)?;
    if omitted > ordinals.len() {
        return Err(Error::Protocol);
    }
    if omitted == ordinals.len() {
        return Err(Error::Context);
    }
    ordinals.drain(..omitted);
    Ok(ordinals)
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

pub(crate) fn strip_hidden_reasoning(text: &str) -> String {
    let mut cleaned = text.to_owned();
    for tag in ["think", "thought", "reasoning"] {
        cleaned = strip_reasoning_tag(&cleaned, tag);
    }
    cleaned.trim().to_owned()
}

async fn collect(generation: &mut Generation) -> Result<(String, Completion), Error> {
    let mut text = String::new();
    loop {
        match generation.next().await.ok_or(Error::Disconnected)?.kind {
            EventKind::Delta(delta) => {
                if delta.len() > MAX_SUMMARY_BYTES - text.len() {
                    return Err(Error::Limit);
                }
                text.push_str(&delta);
            }
            EventKind::Terminal(Terminal::Completed(usage)) => {
                if usage.reason == FinishReason::Length {
                    return Err(Error::Limit);
                }
                let cleaned = strip_hidden_reasoning(&text);
                if cleaned.is_empty() {
                    return Err(Error::Protocol);
                }
                return Ok((cleaned, usage));
            }
            EventKind::Terminal(Terminal::Cancelled) => return Err(Error::Stopped),
            EventKind::Terminal(Terminal::Failed(error)) => return Err(error),
        }
    }
}

impl Runtime {
    /// Summarizes the fitting suffix of completed pairs strictly before the newest user.
    /// Send a unit value to cancel (Stopped). Dropping the sender reports Disconnected.
    pub async fn compact_turns(
        &mut self,
        pairs: Vec<CompactionPair>,
        newest_user_ordinal: i64,
        mut cancel: oneshot::Receiver<()>,
    ) -> Result<CompactionSummary, Error> {
        let deadline = Instant::now() + TIME_LIMIT;
        let (request, ordinals) = candidate_request(pairs, newest_user_ordinal)?;
        let cancelled = async move {
            match (&mut cancel).await {
                Ok(()) => Error::Stopped,
                Err(_) => Error::Disconnected,
            }
        };
        tokio::pin!(cancelled);
        let (prepared, budget) = tokio::select! {
            biased;
            error = &mut cancelled => return Err(error),
            result = timeout_at(deadline, self.prepare_turn(request)) => result.map_err(|_| Error::Timeout)??,
        };
        let source_ordinals = retained_sources(ordinals, budget.omitted_turns)?;
        let mut generation = self.generate(prepared)?;
        let result = tokio::select! {
            biased;
            error = &mut cancelled => Err(error),
            result = timeout_at(deadline, collect(&mut generation)) => result.unwrap_or(Err(Error::Timeout)),
        };
        if result.is_err() {
            // A terminal event already retired its generation. Active streams need cancellation.
            if matches!(self.status(), crate::Status::Generating(_, id) if id == generation.id()) {
                self.cancel(generation.id()).await?;
            }
        }
        drop(generation);
        self.status();
        let (text, usage) = result?;
        if usage.prompt_tokens != budget.prompt_tokens {
            return Err(Error::Protocol);
        }
        Ok(CompactionSummary {
            text,
            source_ordinals,
            usage,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(ordinal: i64) -> CompactionPair {
        CompactionPair {
            user_ordinal: ordinal,
            user: format!("question {ordinal}"),
            assistant_ordinal: ordinal + 1,
            assistant: format!("answer {ordinal}"),
        }
    }

    #[test]
    fn sparse_sources_follow_byte_then_token_selection_and_exclude_newest() {
        let mut oversized = pair(1);
        oversized.user = "x".repeat(MAX_CONTENT_BYTES);
        let (request, sources) =
            candidate_request(vec![oversized, pair(5), pair(9), pair(15)], 15).unwrap();
        let content: Vec<_> = request
            .messages
            .iter()
            .map(|m| m.content.as_str())
            .collect();
        assert_eq!(
            content,
            [
                "question 5",
                "answer 5",
                "question 9",
                "answer 9",
                INSTRUCTION
            ]
        );
        assert_eq!(sources, [5, 6, 9, 10]);
        assert_eq!(retained_sources(sources, 1).unwrap(), [9, 10]);
        assert_eq!(retained_sources(vec![9, 10], 1), Err(Error::Context));
    }

    #[test]
    fn input_bounds_never_split_a_pair() {
        let mut exact = pair(1);
        exact.user = "x".repeat(MAX_CONTENT_BYTES - INSTRUCTION.len() - exact.assistant.len());
        assert!(candidate_request(vec![exact], 3).is_ok());
        assert!(matches!(
            candidate_request(vec![pair(1)], 1),
            Err(Error::Context)
        ));
        assert!(matches!(
            candidate_request(vec![pair(3), pair(3)], 7),
            Err(Error::InvalidRequest)
        ));
        let pairs = (0..32).map(|i| pair(2 * i + 1)).collect();
        let (_, sources) = candidate_request(pairs, 65).unwrap();
        assert_eq!(sources, (3..=64).collect::<Vec<_>>());
    }

    #[test]
    fn hidden_reasoning_blocks_are_stripped_from_summaries() {
        assert_eq!(
            strip_hidden_reasoning("<think>chain\nof thought</think>\nKey decision: use SQLite."),
            "Key decision: use SQLite."
        );
        assert_eq!(
            strip_hidden_reasoning("Summary text.<thought>unclosed"),
            "Summary text."
        );
        assert_eq!(
            strip_hidden_reasoning("<reasoning>only hidden</reasoning>"),
            ""
        );
    }
}

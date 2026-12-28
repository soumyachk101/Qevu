//! [INPUT]: Bounded chat history and the selected session's context, template and tokenizer.
//! [OUTPUT]: A recent suffix of complete turns and its measured prompt budget.
//! [POS]: Runtime preflight shares the prompt measurement and fit rule with generation.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::transport::Session;
use crate::{ChatRequest, Error, Message, Role, MAX_CONTENT_BYTES, MAX_MESSAGES, MAX_OUTPUT};
use serde::Serialize;
use std::future::Future;

pub(crate) const CONTEXT_TOKENS: u32 = 4096;
pub(crate) const SAFETY_MARGIN: u32 = 16;
const MAX_HISTORY_MESSAGES: usize = 4096;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnBudget {
    pub context_tokens: u32,
    pub prompt_tokens: u32,
    pub output_reserve: u32,
    pub safety_margin: u32,
    pub omitted_turns: u32,
}

impl TurnBudget {
    pub(crate) fn measured(
        context: u32,
        prompt: u32,
        output: u16,
        omitted: usize,
    ) -> Result<Self, Error> {
        let output_reserve = u32::from(output);
        if u64::from(prompt) + u64::from(SAFETY_MARGIN + output_reserve) > u64::from(context) {
            return Err(Error::Context);
        }
        Ok(Self {
            context_tokens: context,
            prompt_tokens: prompt,
            output_reserve,
            safety_margin: SAFETY_MARGIN,
            omitted_turns: omitted as u32,
        })
    }
}

struct History {
    system_len: usize,
    turns: usize,
    first_candidate: usize,
}

impl History {
    fn inspect(request: &ChatRequest) -> Result<Self, Error> {
        let messages = &request.messages;
        if messages.len() > MAX_HISTORY_MESSAGES {
            return Err(Error::Limit);
        }
        if !(1..=MAX_OUTPUT).contains(&request.max_tokens) {
            return Err(Error::InvalidRequest);
        }
        let (latest, prefix) = messages.split_last().ok_or(Error::InvalidRequest)?;
        let system_len = usize::from(matches!(
            prefix.first().map(|m| &m.role),
            Some(Role::System)
        ));
        let history = &prefix[system_len..];
        let pairs = history.chunks_exact(2);
        if !matches!(latest.role, Role::User)
            || !pairs.remainder().is_empty()
            || pairs
                .clone()
                .any(|p| !matches!((&p[0].role, &p[1].role), (Role::User, Role::Assistant)))
        {
            return Err(Error::InvalidRequest);
        }

        let mut bytes = latest
            .content
            .len()
            .saturating_add(prefix[..system_len].iter().map(|m| m.content.len()).sum());
        if bytes > MAX_CONTENT_BYTES {
            return Err(Error::Limit);
        }
        let turns = pairs.len();
        let mut first_candidate = turns;
        for pair in pairs.rev().take((MAX_MESSAGES - 1 - system_len) / 2) {
            bytes = bytes
                .saturating_add(pair[0].content.len())
                .saturating_add(pair[1].content.len());
            if bytes > MAX_CONTENT_BYTES {
                break;
            }
            first_candidate -= 1;
        }
        let layout = Self {
            system_len,
            turns,
            first_candidate,
        };
        if layout
            .messages(messages, first_candidate)
            .iter()
            .any(|m| m.content.trim().is_empty())
        {
            return Err(Error::InvalidRequest);
        }
        Ok(layout)
    }

    fn messages<'a>(&self, messages: &'a [Message], omitted: usize) -> Vec<&'a Message> {
        messages[..self.system_len]
            .iter()
            .chain(&messages[self.system_len + 2 * omitted..])
            .collect()
    }

    async fn select<F, Fut>(
        &self,
        context: u32,
        output: u16,
        measure: F,
    ) -> Result<TurnBudget, Error>
    where
        F: Fn(usize) -> Fut,
        Fut: Future<Output = Result<u32, Error>>,
    {
        let mut low = self.first_candidate;
        let mut high = self.turns;
        let full = measure(low).await?;
        if let Ok(budget) = TurnBudget::measured(context, full, output, low) {
            return Ok(budget);
        }
        if low == high {
            return Err(Error::Context);
        }
        let mut best = TurnBudget::measured(context, measure(high).await?, output, high)?;
        // Each additional pair adds two framed messages in each supported chat template.
        while high - low > 1 {
            let mid = low + (high - low) / 2;
            if let Ok(budget) = TurnBudget::measured(context, measure(mid).await?, output, mid) {
                high = mid;
                best = budget;
            } else {
                low = mid;
            }
        }
        Ok(best)
    }
}

pub(crate) async fn prepare(
    session: &Session,
    mut request: ChatRequest,
) -> Result<(ChatRequest, TurnBudget), Error> {
    let history = History::inspect(&request)?;
    session.chat_model.check_messages(&request.messages)?;
    let budget = history
        .select(session.chat_model.context, request.max_tokens, |omitted| {
            let chat = session.chat(history.messages(&request.messages, omitted));
            async move { session.prompt_tokens(&chat).await }
        })
        .await?;
    let start = history.system_len;
    request
        .messages
        .drain(start..start + 2 * budget.omitted_turns as usize);
    Ok((request, budget))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::ready;

    fn message(role: Role, content: &str) -> Message {
        Message {
            role,
            content: content.into(),
        }
    }

    #[tokio::test]
    async fn exact_fit_keeps_latest_complete_pair_and_both_mandatory_messages() {
        let request = ChatRequest {
            messages: vec![
                message(Role::System, "system"),
                message(Role::User, "old"),
                message(Role::Assistant, "old answer"),
                message(Role::User, "recent"),
                message(Role::Assistant, "recent answer"),
                message(Role::User, "latest"),
            ],
            max_tokens: 128,
        };
        let layout = History::inspect(&request).unwrap();
        let fixture_counts = [3953, 3952, 21];
        let budget = layout
            .select(CONTEXT_TOKENS, 128, |n| ready(Ok(fixture_counts[n])))
            .await
            .unwrap();
        assert_eq!(budget.omitted_turns, 1);
        assert_eq!(
            budget.prompt_tokens + budget.safety_margin + budget.output_reserve,
            4096
        );
        let retained: Vec<_> = layout
            .messages(&request.messages, 1)
            .iter()
            .map(|m| m.content.as_str())
            .collect();
        assert_eq!(retained, ["system", "recent", "recent answer", "latest"]);
        assert_eq!(
            layout
                .select(CONTEXT_TOKENS, 128, |_| ready(Ok(3953)))
                .await,
            Err(Error::Context)
        );
    }

    #[test]
    fn oversized_pair_is_excluded_before_serializing_and_split_turns_are_rejected() {
        let mut request = ChatRequest {
            messages: vec![
                Message {
                    role: Role::User,
                    content: "x".repeat(MAX_CONTENT_BYTES),
                },
                message(Role::Assistant, "answer"),
                message(Role::User, "latest"),
            ],
            max_tokens: 1,
        };
        assert_eq!(History::inspect(&request).unwrap().first_candidate, 1);
        request.messages.remove(0);
        assert!(matches!(
            History::inspect(&request),
            Err(Error::InvalidRequest)
        ));
    }
}

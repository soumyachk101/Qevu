//! [INPUT]: Arbitrarily fragmented SSE bytes from b12359 chat completions.
//! [OUTPUT]: Ordered visible deltas and one validated finish reason and token count.
//! [POS]: Validates stream framing independently of socket and generation lifetimes.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::{Completion, Error, FinishReason};
use serde_json::Value;

pub(crate) struct Decoder {
    frame: Vec<u8>,
    bytes: usize,
    output: usize,
    visible: bool,
    marker_prefix: String,
    done: bool,
    reason: Option<FinishReason>,
    completion: Option<u32>,
    expected_prompt: u32,
    reservation: u16,
}

impl Decoder {
    pub fn new(expected_prompt: u32, reservation: u16) -> Self {
        Self {
            frame: Vec::new(),
            bytes: 0,
            output: 0,
            visible: false,
            marker_prefix: String::new(),
            done: false,
            reason: None,
            completion: None,
            expected_prompt,
            reservation,
        }
    }

    pub fn feed(&mut self, bytes: &[u8]) -> Result<Vec<String>, Error> {
        if bytes.len() > 1024 * 1024 - self.bytes {
            return Err(Error::Limit);
        }
        self.bytes += bytes.len();
        let mut deltas = Vec::new();
        for &byte in bytes {
            self.frame.push(byte);
            if self.frame.len() > 65536 {
                return Err(Error::Limit);
            }
            if byte == b'\n' && (self.frame.ends_with(b"\n\n") || self.frame.ends_with(b"\n\r\n")) {
                let frame = std::mem::take(&mut self.frame);
                let frame = std::str::from_utf8(&frame).map_err(|_| Error::Protocol)?;
                if let Some(delta) = self.event(frame)? {
                    deltas.push(delta);
                }
            }
        }
        Ok(deltas)
    }

    fn event(&mut self, frame: &str) -> Result<Option<String>, Error> {
        let mut lines = Vec::new();
        for line in frame.lines() {
            if line == "event: error" {
                return Err(Error::Rejected);
            }
            if let Some(data) = line.strip_prefix("data:") {
                lines.push(data.strip_prefix(' ').unwrap_or(data));
            }
        }
        if lines.is_empty() {
            return Ok(None);
        }
        if self.done {
            return Err(Error::Protocol);
        }
        let data = lines.join("\n");
        if data == "[DONE]" {
            if self.reason.is_none() || !self.visible || self.completion.is_none() {
                return Err(Error::Protocol);
            }
            self.done = true;
            return Ok(
                (!self.marker_prefix.is_empty()).then(|| std::mem::take(&mut self.marker_prefix))
            );
        }
        let packet: Value = serde_json::from_str(&data).map_err(|_| Error::Protocol)?;
        let choices = packet["choices"].as_array().ok_or(Error::Protocol)?;
        if !packet["error"].is_null() || choices.len() > 1 {
            return Err(Error::Protocol);
        }
        let mut text = None;
        if let Some(choice) = choices.first() {
            let delta = &choice["delta"];
            if self.reason.is_some()
                || choice["index"] != 0
                || !delta.is_object()
                || !delta["tool_calls"].is_null()
                || !delta["function_call"].is_null()
            {
                return Err(Error::Protocol);
            }
            if !choice["finish_reason"].is_null() {
                self.reason = Some(match choice["finish_reason"].as_str() {
                    Some("length") => FinishReason::Length,
                    Some("stop") => FinishReason::Stop,
                    _ => return Err(Error::Protocol),
                });
            }
            if !delta["content"].is_null() {
                let content = delta["content"].as_str().ok_or(Error::Protocol)?;
                self.output += content.len();
                if self.output > 65536 {
                    return Err(Error::Limit);
                }
                if !content.is_empty() {
                    self.visible |= !content.trim().is_empty();
                    text = self.visible_delta(content)?;
                }
            }
        }
        if !packet["usage"].is_null() {
            let usage = &packet["usage"];
            let output = usage["completion_tokens"].as_u64().ok_or(Error::Protocol)?;
            let prompt = u64::from(self.expected_prompt);
            if self.completion.is_some()
                || output == 0
                || output > u64::from(self.reservation)
                || usage["prompt_tokens"].as_u64() != Some(prompt)
                || usage["total_tokens"].as_u64() != Some(prompt + output)
            {
                return Err(Error::Protocol);
            }
            self.completion = Some(output as u32);
        }
        Ok(text)
    }

    // A marker can straddle two SSE events. Retain only its possible ASCII prefix.
    fn visible_delta(&mut self, content: &str) -> Result<Option<String>, Error> {
        const MARKERS: [&str; 3] = ["<think>", "<channel>", "<|channel|>"];
        let mut text = std::mem::take(&mut self.marker_prefix);
        text.push_str(content);
        let lower = text.to_ascii_lowercase();
        if MARKERS.iter().any(|marker| lower.contains(*marker)) {
            return Err(Error::Protocol);
        }
        if let Some(start) = lower.rfind('<') {
            if MARKERS
                .iter()
                .any(|marker| marker.starts_with(&lower[start..]))
            {
                self.marker_prefix = text.split_off(start);
            }
        }
        Ok((!text.is_empty()).then_some(text))
    }

    pub fn finish(self) -> Result<Completion, Error> {
        if !self.done || !self.frame.iter().all(u8::is_ascii_whitespace) {
            return Err(Error::Protocol);
        }
        Ok(Completion {
            reason: self.reason.ok_or(Error::Protocol)?,
            prompt_tokens: self.expected_prompt,
            completion_tokens: self.completion.ok_or(Error::Protocol)?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const SSE: &str = concat!(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"水\"},\"finish_reason\":null}]}\r\n\r\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
        "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":1,\"total_tokens\":11}}\n\n",
        "data: [DONE]\n\n"
    );

    #[test]
    fn fragmented_unicode_and_usage() {
        let mut decoder = Decoder::new(10, 3);
        let mut output = Vec::new();
        for byte in SSE.as_bytes().chunks(1) {
            output.extend(decoder.feed(byte).unwrap());
        }
        assert_eq!(output, ["水"]);
        assert_eq!(decoder.finish().unwrap().completion_tokens, 1);
    }

    #[test]
    fn rejects_incomplete_oversized_and_stale_frames() {
        let mut decoder = Decoder::new(10, 3);
        decoder.feed(SSE.as_bytes()).unwrap();
        assert_eq!(decoder.feed(b"data: [DONE]\n\n"), Err(Error::Protocol));
        let mut decoder = Decoder::new(10, 3);
        decoder
            .feed(SSE.trim_end_matches("data: [DONE]\n\n").as_bytes())
            .unwrap();
        assert_eq!(decoder.finish(), Err(Error::Protocol));
        assert_eq!(
            Decoder::new(10, 3).feed(&vec![b'x'; 65537]),
            Err(Error::Limit)
        );
    }
}

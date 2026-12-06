//! [INPUT]: Parsed document pages and line bounds.
//! [OUTPUT]: Deduplicated, line-aligned chunks with page numbers, 1-indexed line ranges, and SHA-256 content hashes.
//! [POS]: Bridges document extraction to FTS5 storage and retrieval citation anchors.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::parser::ParsedDocument;
use crate::security::MAX_CHUNKS_PER_DOCUMENT;
use crate::{Error, Result};
use sha2::{Digest, Sha256};

const TARGET_CHUNK_CHARS: usize = 1600; // ~400-500 tokens
const OVERLAP_CHARS: usize = 240; // ~60-80 tokens

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DocumentChunk {
    pub ordinal: usize,
    pub text: String,
    pub content_hash: String,
    pub page: Option<u32>,
    pub line_start: usize,
    pub line_end: usize,
    pub token_estimate: usize,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn estimate_tokens(text: &str) -> usize {
    let chars = text.chars().count();
    let words = text.split_whitespace().count();
    words.max(chars.div_ceil(4))
}

pub fn chunk_document(doc: &ParsedDocument) -> Result<Vec<DocumentChunk>> {
    let mut chunks = Vec::new();
    let mut global_line_offset = 0usize;

    for page in &doc.pages {
        let lines: Vec<&str> = page.text.lines().collect();
        if lines.is_empty() {
            continue;
        }
        let page_line_base = if page.page.is_some() {
            0
        } else {
            global_line_offset
        };

        let mut start = 0usize;
        while start < lines.len() {
            let mut end = start;
            let mut char_count = 0usize;
            while end < lines.len() {
                let line_len = lines[end].len() + 1;
                if end > start && char_count + line_len > TARGET_CHUNK_CHARS {
                    break;
                }
                char_count += line_len;
                end += 1;
            }
            let slice_text = lines[start..end].join("\n");
            if !slice_text.trim().is_empty() {
                if chunks.len() >= MAX_CHUNKS_PER_DOCUMENT {
                    return Err(Error::ResourceLimit);
                }
                let ordinal = chunks.len() + 1;
                let line_start = page_line_base + start + 1;
                let line_end = page_line_base + end;
                chunks.push(DocumentChunk {
                    ordinal,
                    content_hash: sha256_hex(slice_text.as_bytes()),
                    token_estimate: estimate_tokens(&slice_text),
                    text: slice_text,
                    page: page.page,
                    line_start,
                    line_end,
                });
            }
            if end >= lines.len() {
                break;
            }
            // Step back by overlap lines without causing an infinite loop.
            let mut back_chars = 0usize;
            let mut next_start = end;
            while next_start > start + 1 {
                let prev_len = lines[next_start - 1].len() + 1;
                if back_chars + prev_len > OVERLAP_CHARS {
                    break;
                }
                back_chars += prev_len;
                next_start -= 1;
            }
            start = if next_start == end { end } else { next_start };
        }
        global_line_offset += lines.len();
    }

    Ok(chunks)
}

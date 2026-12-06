//! [INPUT]: Bounded local file bytes and classified document format.
//! [OUTPUT]: Normalized UTF-8 pages with line structure; rejects macros, traversal, bombs, and malformed files.
//! [POS]: Pure-Rust parser boundary for TXT, Markdown, source code, PDF, and DOCX without external processes.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::security::{contains_secret_content, is_binary_bytes, MAX_EXPANDED_BYTES};
use crate::{Error, Result};
use flate2::read::{DeflateDecoder, ZlibDecoder};
use quick_xml::events::Event;
use quick_xml::Reader;
use std::io::Read;
use std::path::Path;

const MAX_ZIP_ENTRIES: usize = 1024;
const MAX_XML_EVENTS: usize = 1_000_000;
const MAX_PDF_STREAMS: usize = 4096;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DocumentFormat {
    Text,
    Markdown,
    Code,
    Pdf,
    Docx,
}

impl DocumentFormat {
    pub fn media_type(self) -> &'static str {
        match self {
            Self::Text => "text/plain",
            Self::Markdown => "text/markdown",
            Self::Code => "text/x-code",
            Self::Pdf => "application/pdf",
            Self::Docx => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExtractedPage {
    pub page: Option<u32>,
    pub text: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParsedDocument {
    pub media_type: String,
    pub pages: Vec<ExtractedPage>,
    pub total_lines: usize,
}

pub fn classify_path(path: &Path) -> Option<DocumentFormat> {
    let name = path.file_name()?.to_string_lossy();
    let lower_name = name.to_ascii_lowercase();
    if matches!(
        lower_name.as_str(),
        "makefile" | "dockerfile" | "cargo.lock" | "justfile" | "rakefile" | "gemfile"
    ) {
        return Some(DocumentFormat::Code);
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())?;
    match ext.as_str() {
        "txt" | "log" | "csv" | "tsv" => Some(DocumentFormat::Text),
        "md" | "markdown" | "rst" | "adoc" => Some(DocumentFormat::Markdown),
        "pdf" => Some(DocumentFormat::Pdf),
        "docx" => Some(DocumentFormat::Docx),
        "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "go" | "java" | "c" | "h"
        | "cpp" | "hpp" | "cc" | "cs" | "rb" | "php" | "swift" | "kt" | "kts" | "scala" | "sh"
        | "bash" | "zsh" | "sql" | "toml" | "yaml" | "yml" | "json" | "css" | "scss" | "html"
        | "htm" | "xml" | "svelte" | "vue" | "lua" | "r" | "dart" | "ex" | "exs" | "zig"
        | "proto" | "graphql" | "gql" => Some(DocumentFormat::Code),
        _ => None,
    }
}

pub fn normalize_text(raw: &str) -> String {
    let normalized = raw
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\0', "");
    let lines: Vec<&str> = normalized.lines().map(|l| l.trim_end()).collect();
    let mut out = lines.join("\n");
    if normalized.ends_with('\n') && !out.is_empty() {
        out.push('\n');
    }
    out
}

pub fn parse_bytes(format: DocumentFormat, bytes: &[u8]) -> Result<ParsedDocument> {
    let pages = match format {
        DocumentFormat::Text | DocumentFormat::Markdown | DocumentFormat::Code => {
            if is_binary_bytes(bytes) {
                return Err(Error::BinaryFile);
            }
            let text = std::str::from_utf8(bytes).map_err(|_| Error::BinaryFile)?;
            if contains_secret_content(text) {
                return Err(Error::SecretDetected);
            }
            vec![ExtractedPage {
                page: None,
                text: normalize_text(text),
            }]
        }
        DocumentFormat::Pdf => {
            let pages = parse_pdf(bytes)?;
            for p in &pages {
                if contains_secret_content(&p.text) {
                    return Err(Error::SecretDetected);
                }
            }
            pages
        }
        DocumentFormat::Docx => {
            let pages = parse_docx(bytes)?;
            for p in &pages {
                if contains_secret_content(&p.text) {
                    return Err(Error::SecretDetected);
                }
            }
            pages
        }
    };
    let total_lines = pages
        .iter()
        .map(|p| p.text.lines().count().max(usize::from(!p.text.is_empty())))
        .sum();
    Ok(ParsedDocument {
        media_type: format.media_type().to_owned(),
        pages,
        total_lines,
    })
}

// =============================================================================
// Bounded Pure-Rust DOCX Parser (ZIP + quick-xml)
// =============================================================================

fn le_u16(bytes: &[u8], offset: usize) -> Result<u16> {
    let slice = bytes
        .get(offset..offset + 2)
        .ok_or(Error::MalformedDocument)?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn le_u32(bytes: &[u8], offset: usize) -> Result<u32> {
    let slice = bytes
        .get(offset..offset + 4)
        .ok_or(Error::MalformedDocument)?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn is_safe_zip_entry(name: &str) -> bool {
    if name.is_empty()
        || name.starts_with('/')
        || name.starts_with('\\')
        || name.contains('\\')
        || name.contains('\0')
        || name.contains(':')
    {
        return false;
    }
    !name.split('/').any(|seg| seg == "..")
}

fn decompress_bounded<R: Read>(mut reader: R, budget: usize) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut limited = reader.by_ref().take((budget as u64) + 1);
    limited
        .read_to_end(&mut out)
        .map_err(|_| Error::MalformedDocument)?;
    if out.len() > budget {
        return Err(Error::ResourceLimit);
    }
    Ok(out)
}

fn parse_docx(bytes: &[u8]) -> Result<Vec<ExtractedPage>> {
    if !bytes.starts_with(b"PK\x03\x04") && !bytes.starts_with(b"PK\x05\x06") {
        return Err(Error::MalformedDocument);
    }

    // Locate End of Central Directory (EOCD: PK\x05\x06) within the trailing 66 KiB.
    let search_start = bytes.len().saturating_sub(65_557);
    let eocd_pos = (search_start..=bytes.len().saturating_sub(22))
        .rev()
        .find(|&pos| bytes[pos..pos + 4] == *b"PK\x05\x06")
        .ok_or(Error::MalformedDocument)?;

    let entry_count = usize::from(le_u16(bytes, eocd_pos + 10)?);
    if entry_count == 0 || entry_count > MAX_ZIP_ENTRIES {
        return Err(if entry_count == 0 {
            Error::MalformedDocument
        } else {
            Error::ResourceLimit
        });
    }
    let cd_size =
        usize::try_from(le_u32(bytes, eocd_pos + 12)?).map_err(|_| Error::ResourceLimit)?;
    let cd_offset =
        usize::try_from(le_u32(bytes, eocd_pos + 16)?).map_err(|_| Error::ResourceLimit)?;
    let cd_end = cd_offset
        .checked_add(cd_size)
        .ok_or(Error::MalformedDocument)?;
    if cd_end > eocd_pos {
        return Err(Error::MalformedDocument);
    }

    let mut pos = cd_offset;
    let mut doc_entry: Option<(u16, u32, u32, u32)> = None;
    for _ in 0..entry_count {
        if pos + 46 > cd_end || bytes[pos..pos + 4] != *b"PK\x01\x02" {
            return Err(Error::MalformedDocument);
        }
        let flags = le_u16(bytes, pos + 8)?;
        if flags & 0x0001 != 0 {
            return Err(Error::UnsafeDocument);
        }
        let method = le_u16(bytes, pos + 10)?;
        let comp_size = le_u32(bytes, pos + 20)?;
        let uncomp_size = le_u32(bytes, pos + 24)?;
        let name_len = usize::from(le_u16(bytes, pos + 28)?);
        let extra_len = usize::from(le_u16(bytes, pos + 30)?);
        let comment_len = usize::from(le_u16(bytes, pos + 32)?);
        let local_header_offset = le_u32(bytes, pos + 42)?;

        let name_start = pos + 46;
        let name_end = name_start + name_len;
        let next_pos = name_end + extra_len + comment_len;
        if next_pos > cd_end {
            return Err(Error::MalformedDocument);
        }
        let name = std::str::from_utf8(&bytes[name_start..name_end])
            .map_err(|_| Error::MalformedDocument)?;
        if !is_safe_zip_entry(name) {
            return Err(Error::UnsafeDocument);
        }
        let lower = name.to_ascii_lowercase();
        if lower.contains("vbaproject.bin") || lower.contains("vbadata.xml") {
            return Err(Error::UnsafeDocument);
        }
        if name == "word/document.xml" {
            if usize::try_from(uncomp_size).unwrap_or(usize::MAX) > MAX_EXPANDED_BYTES {
                return Err(Error::ResourceLimit);
            }
            doc_entry = Some((method, comp_size, uncomp_size, local_header_offset));
        }
        pos = next_pos;
    }

    let (method, comp_size, uncomp_size, local_offset) =
        doc_entry.ok_or(Error::MalformedDocument)?;
    let local_offset = usize::try_from(local_offset).map_err(|_| Error::MalformedDocument)?;
    if local_offset + 30 > cd_offset || bytes[local_offset..local_offset + 4] != *b"PK\x03\x04" {
        return Err(Error::MalformedDocument);
    }
    let l_name_len = usize::from(le_u16(bytes, local_offset + 26)?);
    let l_extra_len = usize::from(le_u16(bytes, local_offset + 28)?);
    let data_start = local_offset + 30 + l_name_len + l_extra_len;
    let data_end = data_start
        .checked_add(usize::try_from(comp_size).map_err(|_| Error::ResourceLimit)?)
        .ok_or(Error::MalformedDocument)?;
    if data_end > cd_offset {
        return Err(Error::MalformedDocument);
    }
    let payload = &bytes[data_start..data_end];
    let xml_bytes = match method {
        0 => {
            if payload.len() > MAX_EXPANDED_BYTES {
                return Err(Error::ResourceLimit);
            }
            payload.to_vec()
        }
        8 => {
            let out = decompress_bounded(DeflateDecoder::new(payload), MAX_EXPANDED_BYTES)?;
            if uncomp_size != 0
                && out.len() != uncomp_size as usize
                && out.len() > MAX_EXPANDED_BYTES
            {
                return Err(Error::ResourceLimit);
            }
            out
        }
        _ => return Err(Error::UnsupportedOrMalformed()),
    };

    let xml_str = std::str::from_utf8(&xml_bytes).map_err(|_| Error::MalformedDocument)?;
    extract_docx_xml_pages(xml_str)
}

impl Error {
    #[allow(non_snake_case)]
    fn UnsupportedOrMalformed() -> Self {
        Self::MalformedDocument
    }
}

fn extract_docx_xml_pages(xml: &str) -> Result<Vec<ExtractedPage>> {
    let mut reader = Reader::from_str(xml);
    let mut pages = Vec::new();
    let mut current = String::new();
    let mut page_num = 1u32;
    let mut in_text = false;
    let mut events = 0usize;

    loop {
        events += 1;
        if events > MAX_XML_EVENTS {
            return Err(Error::ResourceLimit);
        }
        match reader.read_event() {
            Ok(Event::Start(e)) => match e.local_name().as_ref() {
                "t" => in_text = true,
                "tab" => current.push('\t'),
                "lastRenderedPageBreak" => {
                    push_docx_page(&mut pages, &mut current, &mut page_num);
                }
                "br" => {
                    if is_page_break_attr(&e) {
                        push_docx_page(&mut pages, &mut current, &mut page_num);
                    } else {
                        current.push('\n');
                    }
                }
                _ => {}
            },
            Ok(Event::Empty(e)) => match e.local_name().as_ref() {
                "tab" => current.push('\t'),
                "lastRenderedPageBreak" => {
                    push_docx_page(&mut pages, &mut current, &mut page_num);
                }
                "br" => {
                    if is_page_break_attr(&e) {
                        push_docx_page(&mut pages, &mut current, &mut page_num);
                    } else {
                        current.push('\n');
                    }
                }
                _ => {}
            },
            Ok(Event::Text(e)) if in_text => {
                let decoded = e.xml10_content();
                current.push_str(&decoded);
            }
            Ok(Event::End(e)) => match e.local_name().as_ref() {
                "t" => in_text = false,
                "p" if !current.ends_with('\n') && !current.is_empty() => {
                    current.push('\n');
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(_) => return Err(Error::MalformedDocument),
            _ => {}
        }
    }

    let final_text = normalize_text(&current);
    if !final_text.trim().is_empty() || pages.is_empty() {
        pages.push(ExtractedPage {
            page: Some(page_num),
            text: final_text,
        });
    }
    Ok(pages)
}

fn is_page_break_attr(e: &quick_xml::events::BytesStart<'_>) -> bool {
    e.attributes()
        .flatten()
        .any(|attr| attr.key.local_name().as_ref() == "type" && attr.value.as_ref() == "page")
}

fn push_docx_page(pages: &mut Vec<ExtractedPage>, current: &mut String, page_num: &mut u32) {
    let text = normalize_text(current);
    current.clear();
    if !text.trim().is_empty() {
        pages.push(ExtractedPage {
            page: Some(*page_num),
            text,
        });
    }
    *page_num += 1;
}

// =============================================================================
// Bounded Pure-Rust PDF Parser
// =============================================================================

fn find_bytes(haystack: &[u8], needle: &[u8], start: usize) -> Option<usize> {
    if needle.is_empty() || start + needle.len() > haystack.len() {
        return None;
    }
    haystack[start..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|offset| start + offset)
}

fn parse_pdf(bytes: &[u8]) -> Result<Vec<ExtractedPage>> {
    let head = &bytes[..bytes.len().min(1024)];
    if find_bytes(head, b"%PDF-", 0).is_none() {
        return Err(Error::MalformedDocument);
    }
    if find_bytes(bytes, b"/Encrypt", 0).is_some() {
        return Err(Error::UnsafeDocument);
    }

    let mut pages = Vec::new();
    let mut expanded_total = 0usize;
    let mut stream_count = 0usize;
    let mut cursor = 0usize;
    let mut found_any_stream = false;

    while let Some(stream_kw) = find_bytes(bytes, b"stream", cursor) {
        // Ensure "stream" is a standalone keyword followed by \r\n or \n.
        let prev_ok = stream_kw == 0
            || bytes[stream_kw - 1].is_ascii_whitespace()
            || bytes[stream_kw - 1] == b'>';
        let after = stream_kw + 6;
        let data_start = if bytes.get(after..after + 2) == Some(b"\r\n") {
            after + 2
        } else if bytes.get(after) == Some(&b'\n') || bytes.get(after) == Some(&b'\r') {
            after + 1
        } else {
            cursor = after;
            continue;
        };
        if !prev_ok {
            cursor = after;
            continue;
        }
        found_any_stream = true;
        stream_count += 1;
        if stream_count > MAX_PDF_STREAMS {
            return Err(Error::ResourceLimit);
        }

        let endstream_kw =
            find_bytes(bytes, b"endstream", data_start).ok_or(Error::MalformedDocument)?;
        let mut data_end = endstream_kw;
        if data_end > data_start && bytes[data_end - 1] == b'\n' {
            data_end -= 1;
        }
        if data_end > data_start && bytes[data_end - 1] == b'\r' {
            data_end -= 1;
        }
        let window_start = stream_kw.saturating_sub(512).max(cursor);
        let dict_slice = &bytes[window_start..stream_kw];
        let dict_start = dict_slice
            .windows(2)
            .rposition(|w| w == b"<<")
            .map(|pos| window_start + pos)
            .unwrap_or(window_start);
        let dict_bytes = &bytes[dict_start..stream_kw];
        let is_flate = find_bytes(dict_bytes, b"/FlateDecode", 0).is_some()
            || find_bytes(dict_bytes, b"/Fl", 0).is_some();
        let is_image = find_bytes(dict_bytes, b"/Subtype /Image", 0).is_some()
            || find_bytes(dict_bytes, b"/Subtype/Image", 0).is_some();

        if !is_image {
            let remaining = MAX_EXPANDED_BYTES.saturating_sub(expanded_total);
            let stream_data = &bytes[data_start..data_end];
            let decoded = if is_flate {
                decompress_bounded(ZlibDecoder::new(stream_data), remaining)?
            } else {
                if stream_data.len() > remaining {
                    return Err(Error::ResourceLimit);
                }
                stream_data.to_vec()
            };
            expanded_total += decoded.len();

            let extracted = extract_pdf_stream_text(&decoded);
            if !extracted.trim().is_empty() {
                pages.push(ExtractedPage {
                    page: Some(u32::try_from(pages.len() + 1).unwrap_or(u32::MAX)),
                    text: normalize_text(&extracted),
                });
            }
        }
        cursor = endstream_kw + 9;
    }

    // Support minimal uncompressed test PDFs or reject completely empty/non-PDF garbage.
    if pages.is_empty() {
        if !found_any_stream && find_bytes(bytes, b"%%EOF", 0).is_none() {
            return Err(Error::MalformedDocument);
        }
        let fallback = extract_pdf_stream_text(bytes);
        pages.push(ExtractedPage {
            page: Some(1),
            text: normalize_text(&fallback),
        });
    }
    Ok(pages)
}

fn extract_pdf_stream_text(stream: &[u8]) -> String {
    let mut out = String::new();
    let mut i = 0usize;
    let mut pending_strings: Vec<String> = Vec::new();
    let mut in_text_object = false;

    while i < stream.len() {
        match stream[i] {
            b'(' => {
                let (s, next) = read_pdf_literal_string(stream, i + 1);
                pending_strings.push(s);
                i = next;
            }
            b'<' if stream.get(i + 1) != Some(&b'<') => {
                let (s, next) = read_pdf_hex_string(stream, i + 1);
                pending_strings.push(s);
                i = next;
            }
            b'B' if stream.get(i..i + 2) == Some(b"BT") && boundary(stream, i, 2) => {
                in_text_object = true;
                pending_strings.clear();
                i += 2;
            }
            b'E' if stream.get(i..i + 2) == Some(b"ET") && boundary(stream, i, 2) => {
                if in_text_object && !out.ends_with('\n') && !out.is_empty() {
                    out.push('\n');
                }
                in_text_object = false;
                pending_strings.clear();
                i += 2;
            }
            b'T' if in_text_object
                && (stream.get(i..i + 2) == Some(b"Tj") || stream.get(i..i + 2) == Some(b"TJ"))
                && boundary(stream, i, 2) =>
            {
                for part in pending_strings.drain(..) {
                    out.push_str(&part);
                }
                out.push(' ');
                i += 2;
            }
            b'T' if in_text_object
                && (stream.get(i..i + 2) == Some(b"Td")
                    || stream.get(i..i + 2) == Some(b"TD")
                    || stream.get(i..i + 2) == Some(b"T*"))
                && boundary(stream, i, 2) =>
            {
                if !out.ends_with('\n') && !out.is_empty() {
                    out.push('\n');
                }
                pending_strings.clear();
                i += 2;
            }
            b'\'' | b'"' if in_text_object => {
                if !out.ends_with('\n') && !out.is_empty() {
                    out.push('\n');
                }
                for part in pending_strings.drain(..) {
                    out.push_str(&part);
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    out
}

fn boundary(bytes: &[u8], start: usize, len: usize) -> bool {
    let before = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
    let after = bytes
        .get(start + len)
        .is_none_or(|b| !b.is_ascii_alphanumeric());
    before && after
}

fn read_pdf_literal_string(stream: &[u8], mut i: usize) -> (String, usize) {
    let mut out = Vec::new();
    let mut depth = 1usize;
    while i < stream.len() && depth > 0 {
        match stream[i] {
            b'\\' => {
                i += 1;
                if i >= stream.len() {
                    break;
                }
                match stream[i] {
                    b'n' => out.push(b'\n'),
                    b'r' => out.push(b'\r'),
                    b't' => out.push(b'\t'),
                    b'b' => out.push(0x08),
                    b'f' => out.push(0x0c),
                    b'(' | b')' | b'\\' => out.push(stream[i]),
                    b'\r' => {
                        if stream.get(i + 1) == Some(&b'\n') {
                            i += 1;
                        }
                    }
                    b'\n' => {}
                    b'0'..=b'7' => {
                        let mut val = stream[i] - b'0';
                        for _ in 0..2 {
                            if let Some(&d) = stream.get(i + 1) {
                                if (b'0'..=b'7').contains(&d) {
                                    i += 1;
                                    val = val.wrapping_mul(8).wrapping_add(d - b'0');
                                    continue;
                                }
                            }
                            break;
                        }
                        out.push(val);
                    }
                    other => out.push(other),
                }
                i += 1;
            }
            b'(' => {
                depth += 1;
                out.push(b'(');
                i += 1;
            }
            b')' => {
                depth -= 1;
                if depth > 0 {
                    out.push(b')');
                }
                i += 1;
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    (String::from_utf8_lossy(&out).into_owned(), i)
}

fn read_pdf_hex_string(stream: &[u8], mut i: usize) -> (String, usize) {
    let mut hex_digits = Vec::new();
    while i < stream.len() && stream[i] != b'>' {
        if stream[i].is_ascii_hexdigit() {
            hex_digits.push(stream[i]);
        }
        i += 1;
    }
    if i < stream.len() {
        i += 1;
    }
    if hex_digits.len() % 2 == 1 {
        hex_digits.push(b'0');
    }
    let mut bytes = Vec::with_capacity(hex_digits.len() / 2);
    for pair in hex_digits.chunks_exact(2) {
        if let Ok(s) = std::str::from_utf8(pair) {
            if let Ok(val) = u8::from_str_radix(s, 16) {
                bytes.push(val);
            }
        }
    }
    let decoded = if bytes.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(&bytes).into_owned()
    };
    (decoded, i)
}

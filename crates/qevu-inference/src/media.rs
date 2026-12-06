//! [INPUT]: Host-selected local PNG bytes or verified regular file paths.
//! [OUTPUT]: Bounds-checked, metadata-stripped canonical PNG attachments and CSP-safe RGBA previews.
//! [POS]: Multimodal image safety sanitizer before any local runtime prompt leaves Rust.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::Error;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use std::fs::{self, File};
use std::io::{Cursor, ErrorKind, Read};
use std::path::{Component, Path};

pub const MAX_IMAGE_FILE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_IMAGE_DIMENSION: u32 = 2048;
pub const MAX_IMAGE_PIXELS: u64 = 4_194_304;
pub const MAX_DECODE_MEMORY_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_PREVIEW_DIMENSION: u32 = 256;

const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreparedImage {
    pub width: u32,
    pub height: u32,
    pub data_url: String,
    pub preview_width: u32,
    pub preview_height: u32,
    pub preview_rgba: Vec<u8>,
}

fn has_parent_segment(path: &Path) -> bool {
    path.as_os_str()
        .to_string_lossy()
        .split(['/', '\\'])
        .any(|seg| seg == "..")
        || path.components().any(|c| c == Component::ParentDir)
}

fn is_link_or_reparse(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Read and sanitize a host-selected PNG file, rejecting traversal, symlinks, hardlinks, and malformed payloads.
pub fn prepare_png_file(path: &Path) -> Result<PreparedImage, Error> {
    if !path.is_absolute() || path.file_name().is_none() || has_parent_segment(path) {
        return Err(Error::InvalidMedia);
    }
    let parent = path.parent().ok_or(Error::InvalidMedia)?;
    let parent_meta = fs::symlink_metadata(parent).map_err(|e| match e.kind() {
        ErrorKind::NotFound => Error::InvalidMedia,
        _ => Error::Resource,
    })?;
    if !parent_meta.is_dir() || is_link_or_reparse(&parent_meta) {
        return Err(Error::InvalidMedia);
    }
    let meta = fs::symlink_metadata(path).map_err(|_| Error::InvalidMedia)?;
    if !meta.is_file() || is_link_or_reparse(&meta) || meta.len() > MAX_IMAGE_FILE_BYTES as u64 {
        return Err(Error::InvalidMedia);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(Error::InvalidMedia);
        }
    }

    let mut raw = Vec::new();
    File::open(path)
        .map_err(|_| Error::InvalidMedia)?
        .take(MAX_IMAGE_FILE_BYTES as u64 + 1)
        .read_to_end(&mut raw)
        .map_err(|_| Error::InvalidMedia)?;
    if raw.len() > MAX_IMAGE_FILE_BYTES {
        return Err(Error::InvalidMedia);
    }
    prepare_png_bytes(&raw)
}

/// Decode, validate bounds, strip all PNG ancillary metadata chunks, and re-encode a canonical PNG + RGBA preview.
pub fn prepare_png_bytes(raw: &[u8]) -> Result<PreparedImage, Error> {
    if raw.len() < PNG_MAGIC.len()
        || raw.len() > MAX_IMAGE_FILE_BYTES
        || !raw.starts_with(PNG_MAGIC)
    {
        return Err(Error::InvalidMedia);
    }

    let mut decoder = png::Decoder::new_with_limits(
        Cursor::new(raw),
        png::Limits {
            bytes: MAX_DECODE_MEMORY_BYTES,
        },
    );
    decoder.set_transformations(
        png::Transformations::normalize_to_color8() | png::Transformations::ALPHA,
    );
    let mut reader = decoder.read_info().map_err(|_| Error::InvalidMedia)?;
    let info = reader.info();
    let width = info.width;
    let height = info.height;
    if width == 0
        || height == 0
        || width > MAX_IMAGE_DIMENSION
        || height > MAX_IMAGE_DIMENSION
        || u64::from(width).saturating_mul(u64::from(height)) > MAX_IMAGE_PIXELS
    {
        return Err(Error::InvalidMedia);
    }

    let expected_len = usize::try_from(width)
        .ok()
        .and_then(|w| usize::try_from(height).ok().and_then(|h| w.checked_mul(h)))
        .and_then(|px| px.checked_mul(4))
        .ok_or(Error::InvalidMedia)?;
    if expected_len > MAX_DECODE_MEMORY_BYTES {
        return Err(Error::InvalidMedia);
    }

    let mut rgba = vec![0u8; expected_len];
    let frame = reader
        .next_frame(&mut rgba)
        .map_err(|_| Error::InvalidMedia)?;
    if frame.color_type != png::ColorType::Rgba
        || frame.bit_depth != png::BitDepth::Eight
        || frame.buffer_size() != expected_len
    {
        return Err(Error::InvalidMedia);
    }

    // Re-encode strictly IHDR + IDAT + IEND RGBA8 so all EXIF/tEXt/zTXt/iTXt/ICC/pHYs chunks are stripped.
    let mut clean_png = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut clean_png, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|_| Error::InvalidMedia)?;
        writer
            .write_image_data(&rgba)
            .map_err(|_| Error::InvalidMedia)?;
    }

    let (preview_width, preview_height, preview_rgba) = downsample_rgba(width, height, &rgba);
    let data_url = format!("data:image/png;base64,{}", BASE64.encode(&clean_png));
    Ok(PreparedImage {
        width,
        height,
        data_url,
        preview_width,
        preview_height,
        preview_rgba,
    })
}

fn downsample_rgba(width: u32, height: u32, rgba: &[u8]) -> (u32, u32, Vec<u8>) {
    let max_dim = width.max(height);
    if max_dim <= MAX_PREVIEW_DIMENSION {
        return (width, height, rgba.to_vec());
    }
    let pw =
        ((u64::from(width) * u64::from(MAX_PREVIEW_DIMENSION)) / u64::from(max_dim)).max(1) as u32;
    let ph =
        ((u64::from(height) * u64::from(MAX_PREVIEW_DIMENSION)) / u64::from(max_dim)).max(1) as u32;
    let mut out = vec![0u8; (pw * ph * 4) as usize];
    for py in 0..ph {
        let sy = (u64::from(py) * u64::from(height) / u64::from(ph)) as usize;
        for px in 0..pw {
            let sx = (u64::from(px) * u64::from(width) / u64::from(pw)) as usize;
            let src = (sy * width as usize + sx) * 4;
            let dst = (py as usize * pw as usize + px as usize) * 4;
            out[dst..dst + 4].copy_from_slice(&rgba[src..src + 4]);
        }
    }
    (pw, ph, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_png_with_text_chunk(width: u32, height: u32, secret_text: &str) -> Vec<u8> {
        let mut buf = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut buf, width, height);
            enc.set_color(png::ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            enc.add_text_chunk("Comment".into(), secret_text.into())
                .unwrap();
            let mut writer = enc.write_header().unwrap();
            let pixels = vec![120u8; (width * height * 4) as usize];
            writer.write_image_data(&pixels).unwrap();
        }
        buf
    }

    #[test]
    fn strips_metadata_and_normalizes_valid_png() {
        let canary = "EXIF_SECRET_CANARY_COORDINATES";
        let raw = make_png_with_text_chunk(4, 3, canary);
        assert!(raw.windows(canary.len()).any(|w| w == canary.as_bytes()));

        let prepared = prepare_png_bytes(&raw).unwrap();
        assert_eq!(prepared.width, 4);
        assert_eq!(prepared.height, 3);
        assert_eq!(prepared.preview_rgba.len(), 4 * 3 * 4);
        let b64 = prepared
            .data_url
            .strip_prefix("data:image/png;base64,")
            .unwrap();
        let cleaned = BASE64.decode(b64).unwrap();
        assert!(!cleaned
            .windows(canary.len())
            .any(|w| w == canary.as_bytes()));
    }

    #[test]
    fn rejects_non_png_corrupt_and_oversized_dimensions() {
        assert_eq!(
            prepare_png_bytes(b"not a png file"),
            Err(Error::InvalidMedia)
        );
        assert_eq!(prepare_png_bytes(&[]), Err(Error::InvalidMedia));

        let mut truncated = make_png_with_text_chunk(2, 2, "x");
        truncated.truncate(20);
        assert_eq!(prepare_png_bytes(&truncated), Err(Error::InvalidMedia));

        // Craft an IHDR with width 2049 (> MAX_IMAGE_DIMENSION) cleanly rejected by header bounds.
        let big_ihdr = make_png_with_text_chunk(2049, 1, "big");
        assert_eq!(prepare_png_bytes(&big_ihdr), Err(Error::InvalidMedia));
    }

    #[test]
    fn file_loader_rejects_traversal_and_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let img = root.join("sample.png");
        fs::write(&img, make_png_with_text_chunk(2, 2, "clean")).unwrap();

        assert!(prepare_png_file(&img).is_ok());

        let traversal = std::path::PathBuf::from(format!(
            "{}{}sub{}..{}sample.png",
            root.display(),
            std::path::MAIN_SEPARATOR,
            std::path::MAIN_SEPARATOR,
            std::path::MAIN_SEPARATOR
        ));
        assert_eq!(prepare_png_file(&traversal), Err(Error::InvalidMedia));

        #[cfg(unix)]
        {
            let sym = root.join("alias.png");
            std::os::unix::fs::symlink(&img, &sym).unwrap();
            assert_eq!(prepare_png_file(&sym), Err(Error::InvalidMedia));
        }
    }
}

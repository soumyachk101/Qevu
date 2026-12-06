//! [INPUT]: Native file-picker image selections verified in Rust.
//! [OUTPUT]: Bounded staged PNG attachments and CSP-safe RGBA previews.
//! [POS]: Renderer never passes host image paths; attachments are consumed by UUID before multimodal runs.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_inference::{media::prepare_png_file, PreparedImage};
use qevu_storage::Uuid;
use rfd::AsyncFileDialog;
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::Mutex;
use tauri::{State, WebviewWindow};

const MAX_STAGED_IMAGES: usize = 4;

#[derive(Default)]
pub(crate) struct StagedImages {
    entries: Mutex<VecDeque<(Uuid, PreparedImage)>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StagedImageInfo {
    attachment_id: String,
    width: u32,
    height: u32,
    preview_width: u32,
    preview_height: u32,
    preview_rgba: Vec<u8>,
}

impl StagedImages {
    #[cfg(test)]
    pub(crate) fn stage_file(&self, path: &std::path::Path) -> Result<StagedImageInfo, String> {
        let prepared =
            prepare_png_file(path).map_err(|_| "Invalid or unsupported PNG image".to_owned())?;
        self.stage_prepared(prepared)
    }

    pub(crate) fn stage_prepared(
        &self,
        prepared: PreparedImage,
    ) -> Result<StagedImageInfo, String> {
        let id = Uuid::new_v4();
        let info = StagedImageInfo {
            attachment_id: id.to_string(),
            width: prepared.width,
            height: prepared.height,
            preview_width: prepared.preview_width,
            preview_height: prepared.preview_height,
            preview_rgba: prepared.preview_rgba.clone(),
        };
        let mut entries = self.entries.lock().map_err(|_| "Media store unavailable")?;
        if entries.len() >= MAX_STAGED_IMAGES {
            entries.pop_front();
        }
        entries.push_back((id, prepared));
        Ok(info)
    }

    pub(crate) fn take_many(&self, ids: &[String]) -> Result<Vec<PreparedImage>, String> {
        if ids.len() > MAX_STAGED_IMAGES {
            return Err("Too many image attachments".into());
        }
        let mut parsed = Vec::with_capacity(ids.len());
        for raw in ids {
            parsed.push(Uuid::parse_str(raw).map_err(|_| "Invalid image attachment ID")?);
        }
        let mut entries = self.entries.lock().map_err(|_| "Media store unavailable")?;
        let mut taken = Vec::with_capacity(parsed.len());
        for target in parsed {
            let Some(pos) = entries.iter().position(|(id, _)| *id == target) else {
                return Err("Image attachment expired or missing".into());
            };
            let (_, img) = entries.remove(pos).expect("position valid");
            taken.push(img);
        }
        Ok(taken)
    }

    pub(crate) fn discard(&self, id: &str) -> Result<(), String> {
        let target = Uuid::parse_str(id).map_err(|_| "Invalid image attachment ID")?;
        let mut entries = self.entries.lock().map_err(|_| "Media store unavailable")?;
        entries.retain(|(entry_id, _)| *entry_id != target);
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn image_pick_and_prepare(
    window: WebviewWindow,
    state: State<'_, StagedImages>,
) -> Result<Option<StagedImageInfo>, String> {
    let picked = AsyncFileDialog::new()
        .set_parent(&window)
        .add_filter("PNG image", &["png"])
        .pick_file()
        .await;
    let Some(file) = picked else {
        return Ok(None);
    };
    let path = file.path().to_path_buf();
    let prepared = tokio::task::spawn_blocking(move || prepare_png_file(&path))
        .await
        .map_err(|_| "Image worker failed")?
        .map_err(|_| "Invalid or unsupported PNG image".to_owned())?;
    state.stage_prepared(prepared).map(Some)
}

#[tauri::command]
pub(crate) fn image_discard(
    state: State<'_, StagedImages>,
    attachment_id: String,
) -> Result<(), String> {
    state.discard(&attachment_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    // Valid minimal 1x1 RGBA PNG generated cleanly for offline unit tests.
    const SAMPLE_1X1_PNG: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
        0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8,
        0xcf, 0xc0, 0xf0, 0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0x00, 0x00,
        0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];

    #[test]
    fn staged_images_bounds_capacity_and_consumes_once() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let img = root.join("tiny.png");
        fs::write(&img, SAMPLE_1X1_PNG).unwrap();

        let store = StagedImages::default();
        let mut ids = Vec::new();
        for _ in 0..5 {
            ids.push(store.stage_file(&img).unwrap().attachment_id);
        }
        // Capacity cap of 4 evicts the earliest entry.
        assert!(store.take_many(&[ids[0].clone()]).is_err());
        let taken = store.take_many(&[ids[4].clone()]).unwrap();
        assert_eq!(taken.len(), 1);
        assert!(store.take_many(&[ids[4].clone()]).is_err());
    }
}

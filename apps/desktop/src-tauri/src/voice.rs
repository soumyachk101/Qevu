//! [INPUT]: Offline local voice capability check, volatile microphone PCM state, and host confirmation.
//! [OUTPUT]: Capability status, explicit opt-in volatile recording controls, and transcript preview without cloud fallback.
//! [POS]: Disables voice input/output whenever no qualified local offline STT/TTS runtime is installed.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult};
use serde::Serialize;
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State, WebviewWindow};

const MAX_TTS_TEXT_CHARS: usize = 2000;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VoiceCapabilities {
    pub(crate) stt_available: bool,
    pub(crate) tts_available: bool,
    pub(crate) cloud_fallback_blocked: bool,
    pub(crate) always_listening: bool,
    pub(crate) recording: bool,
    pub(crate) reason: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RecordingPhase {
    Idle,
    Recording,
}

pub(crate) trait OfflineVoiceAdapter {
    fn transcribe_pcm(&self, pcm_mono: &[i16], sample_rate_hz: u32)
        -> Result<String, &'static str>;
    fn synthesize_pcm(&self, text: &str) -> Result<Vec<u8>, &'static str>;
}

#[derive(Default)]
struct VolatileBuffer {
    phase: Option<RecordingPhase>,
    pcm_samples: Vec<i16>,
    sample_rate_hz: u32,
}

impl VolatileBuffer {
    fn zero_and_clear(&mut self) {
        self.pcm_samples.fill(0);
        self.pcm_samples.clear();
        self.sample_rate_hz = 0;
        self.phase = Some(RecordingPhase::Idle);
    }
}

impl Drop for VolatileBuffer {
    fn drop(&mut self) {
        self.zero_and_clear();
    }
}

#[derive(Default)]
pub(crate) struct VoiceSession {
    inner: Mutex<VolatileBuffer>,
}

impl VoiceSession {
    pub(crate) fn is_recording(&self) -> bool {
        self.inner
            .lock()
            .map(|guard| guard.phase == Some(RecordingPhase::Recording))
            .unwrap_or(false)
    }

    pub(crate) fn start_volatile_capture(
        &self,
        capabilities: &VoiceCapabilities,
        permission_granted: bool,
    ) -> Result<(), String> {
        if !capabilities.stt_available || !capabilities.cloud_fallback_blocked {
            return Err(
                "Offline speech-to-text is disabled; cloud speech fallback is blocked.".into(),
            );
        }
        if !permission_granted {
            return Err("Microphone permission denied.".into());
        }
        let mut guard = self.inner.lock().map_err(|_| "Voice state unavailable")?;
        if guard.phase == Some(RecordingPhase::Recording) {
            return Err("Recording is already active.".into());
        }
        guard.zero_and_clear();
        guard.phase = Some(RecordingPhase::Recording);
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn push_fixture_wav(&self, wav_bytes: &[u8]) -> Result<(), &'static str> {
        let (rate, samples) = parse_offline_wav_pcm(wav_bytes)?;
        let mut guard = self.inner.lock().map_err(|_| "Voice state unavailable")?;
        if guard.phase != Some(RecordingPhase::Recording) {
            return Err("Not recording");
        }
        guard.sample_rate_hz = rate;
        guard.pcm_samples = samples;
        Ok(())
    }

    pub(crate) fn stop_and_transcribe(
        &self,
        adapter: &dyn OfflineVoiceAdapter,
    ) -> Result<String, String> {
        let mut guard = self.inner.lock().map_err(|_| "Voice state unavailable")?;
        if guard.phase != Some(RecordingPhase::Recording) {
            return Err("No active voice recording.".into());
        }
        let result = adapter
            .transcribe_pcm(&guard.pcm_samples, guard.sample_rate_hz)
            .map_err(str::to_owned);
        // Never persist audio recordings by default; overwrite and release volatile PCM buffer immediately.
        guard.zero_and_clear();
        result
    }

    pub(crate) fn cancel(&self) -> Result<(), String> {
        let mut guard = self.inner.lock().map_err(|_| "Voice state unavailable")?;
        guard.zero_and_clear();
        Ok(())
    }
}

struct UnprovisionedLocalVoiceAdapter;

impl OfflineVoiceAdapter for UnprovisionedLocalVoiceAdapter {
    fn transcribe_pcm(
        &self,
        _pcm_mono: &[i16],
        _sample_rate_hz: u32,
    ) -> Result<String, &'static str> {
        Err("Offline STT model is not installed; cloud dictation APIs are disabled.")
    }

    fn synthesize_pcm(&self, _text: &str) -> Result<Vec<u8>, &'static str> {
        Err("Offline TTS model is not installed; cloud speech APIs are disabled.")
    }
}

pub(crate) fn detect_local_capabilities(voice_dir: &Path, recording: bool) -> VoiceCapabilities {
    let manifest = voice_dir.join("voice-engine.json");
    let has_qualified_local_bundle = manifest.is_file();
    if !has_qualified_local_bundle {
        return VoiceCapabilities {
            stt_available: false,
            tts_available: false,
            cloud_fallback_blocked: true,
            always_listening: false,
            recording,
            reason: "Offline voice is disabled: no qualified local STT/TTS engine is installed. OS speech APIs that may route audio to cloud are blocked.".into(),
        };
    }
    VoiceCapabilities {
        stt_available: false,
        tts_available: false,
        cloud_fallback_blocked: true,
        always_listening: false,
        recording,
        reason: "Offline voice bundle present but unverified for offline execution; kept disabled to prevent cloud fallback.".into(),
    }
}

/// Parse bounded 16-bit PCM RIFF/WAV bytes without touching disk.
#[cfg(test)]
pub(crate) fn parse_offline_wav_pcm(raw: &[u8]) -> Result<(u32, Vec<i16>), &'static str> {
    const MAX_WAV_FIXTURE_BYTES: usize = 4 * 1024 * 1024;
    if raw.len() < 44 || raw.len() > MAX_WAV_FIXTURE_BYTES {
        return Err("Invalid WAV length");
    }
    if &raw[0..4] != b"RIFF" || &raw[8..12] != b"WAVE" {
        return Err("Invalid WAV header");
    }
    let mut cursor = 12usize;
    let mut channels: Option<u16> = None;
    let mut sample_rate: Option<u32> = None;
    let mut bits_per_sample: Option<u16> = None;
    let mut data_slice: Option<&[u8]> = None;

    while cursor + 8 <= raw.len() {
        let id = &raw[cursor..cursor + 4];
        let size = u32::from_le_bytes(raw[cursor + 4..cursor + 8].try_into().unwrap()) as usize;
        cursor += 8;
        if cursor.saturating_add(size) > raw.len() {
            return Err("Truncated WAV chunk");
        }
        let payload = &raw[cursor..cursor + size];
        if id == b"fmt " && payload.len() >= 16 {
            let format = u16::from_le_bytes(payload[0..2].try_into().unwrap());
            let ch = u16::from_le_bytes(payload[2..4].try_into().unwrap());
            let rate = u32::from_le_bytes(payload[4..8].try_into().unwrap());
            let bits = u16::from_le_bytes(payload[14..16].try_into().unwrap());
            if format != 1
                || !(1..=2).contains(&ch)
                || !(8_000..=48_000).contains(&rate)
                || bits != 16
            {
                return Err("Unsupported WAV PCM format");
            }
            channels = Some(ch);
            sample_rate = Some(rate);
            bits_per_sample = Some(bits);
        } else if id == b"data" {
            data_slice = Some(payload);
        }
        cursor += size + (size % 2);
    }

    let (Some(ch), Some(rate), Some(_), Some(data)) =
        (channels, sample_rate, bits_per_sample, data_slice)
    else {
        return Err("Missing fmt or data chunk");
    };
    let frame_bytes = usize::from(ch) * 2;
    if data.is_empty() || data.len() % frame_bytes != 0 {
        return Err("Invalid PCM sample alignment");
    }
    let mut mono = Vec::with_capacity(data.len() / frame_bytes);
    for frame in data.chunks_exact(frame_bytes) {
        let left = i16::from_le_bytes([frame[0], frame[1]]);
        if ch == 1 {
            mono.push(left);
        } else {
            let right = i16::from_le_bytes([frame[2], frame[3]]);
            mono.push(((i32::from(left) + i32::from(right)) / 2) as i16);
        }
    }
    Ok((rate, mono))
}

#[tauri::command]
pub(crate) fn voice_capabilities(
    app: AppHandle,
    state: State<'_, VoiceSession>,
) -> Result<VoiceCapabilities, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "Voice directory unavailable")?
        .join("voice");
    Ok(detect_local_capabilities(&dir, state.is_recording()))
}

#[tauri::command]
pub(crate) async fn voice_start_recording(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, VoiceSession>,
) -> Result<(), String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "Voice directory unavailable")?
        .join("voice");
    let caps = detect_local_capabilities(&dir, state.is_recording());
    if !caps.stt_available {
        return Err(caps.reason);
    }
    let answer = AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title("Allow microphone input?")
        .set_description("Record voice temporarily in memory for offline transcription. Qevu never saves audio files or sends audio to cloud services.")
        .set_buttons(MessageButtons::YesNo)
        .show()
        .await;
    state.start_volatile_capture(&caps, answer == MessageDialogResult::Yes)
}

#[tauri::command]
pub(crate) fn voice_stop_recording(state: State<'_, VoiceSession>) -> Result<String, String> {
    let adapter = UnprovisionedLocalVoiceAdapter;
    state.stop_and_transcribe(&adapter)
}

#[tauri::command]
pub(crate) fn voice_cancel_recording(state: State<'_, VoiceSession>) -> Result<(), String> {
    state.cancel()
}

#[tauri::command]
pub(crate) fn voice_speak_text(app: AppHandle, text: String) -> Result<(), String> {
    if text.trim().is_empty() || text.chars().count() > MAX_TTS_TEXT_CHARS {
        return Err("Invalid voice text length".into());
    }
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "Voice directory unavailable")?
        .join("voice");
    let caps = detect_local_capabilities(&dir, false);
    if !caps.tts_available {
        return Err(caps.reason);
    }
    UnprovisionedLocalVoiceAdapter
        .synthesize_pcm(&text)
        .map(|_| ())
        .map_err(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FixtureVoiceAdapter;

    impl OfflineVoiceAdapter for FixtureVoiceAdapter {
        fn transcribe_pcm(
            &self,
            pcm_mono: &[i16],
            sample_rate_hz: u32,
        ) -> Result<String, &'static str> {
            if sample_rate_hz != 16_000 || pcm_mono.len() < 4 {
                return Err("Bad fixture audio");
            }
            Ok("offline voice transcript preview".into())
        }

        fn synthesize_pcm(&self, _text: &str) -> Result<Vec<u8>, &'static str> {
            Ok(vec![0, 1, 2, 3])
        }
    }

    fn sample_pcm_wav(samples: &[i16], sample_rate_hz: u32) -> Vec<u8> {
        let data_len = (samples.len() * 2) as u32;
        let mut out = Vec::with_capacity(44 + data_len as usize);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + data_len).to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes()); // PCM
        out.extend_from_slice(&1u16.to_le_bytes()); // mono
        out.extend_from_slice(&sample_rate_hz.to_le_bytes());
        out.extend_from_slice(&(sample_rate_hz * 2).to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_len.to_le_bytes());
        for s in samples {
            out.extend_from_slice(&s.to_le_bytes());
        }
        out
    }

    #[test]
    fn disables_when_unprovisioned_with_no_cloud_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let caps = detect_local_capabilities(dir.path(), false);
        assert!(!caps.stt_available);
        assert!(!caps.tts_available);
        assert!(caps.cloud_fallback_blocked);
        assert!(!caps.always_listening);

        let session = VoiceSession::default();
        assert!(session.start_volatile_capture(&caps, true).is_err());
    }

    #[test]
    fn processes_offline_wav_fixture_in_memory_and_clears_buffer_on_stop_or_cancel() {
        let caps = VoiceCapabilities {
            stt_available: true,
            tts_available: true,
            cloud_fallback_blocked: true,
            always_listening: false,
            recording: false,
            reason: String::new(),
        };
        let session = VoiceSession::default();
        assert!(session.start_volatile_capture(&caps, false).is_err());

        session.start_volatile_capture(&caps, true).unwrap();
        assert!(session.is_recording());
        let wav = sample_pcm_wav(&[120, -120, 440, -440, 200, -200], 16_000);
        session.push_fixture_wav(&wav).unwrap();

        let transcript = session.stop_and_transcribe(&FixtureVoiceAdapter).unwrap();
        assert_eq!(transcript, "offline voice transcript preview");
        assert!(!session.is_recording());
        assert!(session.inner.lock().unwrap().pcm_samples.is_empty());

        session.start_volatile_capture(&caps, true).unwrap();
        session.push_fixture_wav(&wav).unwrap();
        session.cancel().unwrap();
        assert!(!session.is_recording());
        assert!(session.inner.lock().unwrap().pcm_samples.is_empty());
    }
}

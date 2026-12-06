/**
 * [INPUT]: Tauri invokes offline voice capability inspection and volatile capture controls.
 * [OUTPUT]: Typed wrappers for push-to-talk volatile capture, stop/cancel, transcript preview, and offline TTS.
 * [POS]: Voice stays strictly push-to-talk in memory only and never falls back silently to cloud APIs.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";

export interface VoiceCapabilities {
	sttAvailable: boolean;
	ttsAvailable: boolean;
	cloudFallbackBlocked: boolean;
	alwaysListening: boolean;
	recording: boolean;
	reason: string;
}

export function getVoiceCapabilities() {
	return invoke<VoiceCapabilities>("voice_capabilities");
}

export function startVoiceRecording() {
	return invoke<void>("voice_start_recording");
}

export function stopVoiceRecording() {
	return invoke<string>("voice_stop_recording");
}

export function cancelVoiceRecording() {
	return invoke<void>("voice_cancel_recording");
}

export function speakOfflineText(text: string) {
	return invoke<void>("voice_speak_text", { text });
}

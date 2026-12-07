/**
 * [INPUT]: Native offline voice capabilities, volatile recording state, and transcript previews.
 * [OUTPUT]: Accessible voice status indicator, push-to-talk controls, cancel discard, and no-cloud warning.
 * [POS]: Disables mic/TTS when no qualified offline engine is present; never enables always-listening.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useState } from "react";
import { AudioLinesIcon } from "./AudioLinesIcon";
import {
	cancelVoiceRecording,
	getVoiceCapabilities,
	speakOfflineText,
	startVoiceRecording,
	stopVoiceRecording,
	type VoiceCapabilities,
} from "./lib/ipc/voice";

export function VoicePanel() {
	const [capabilities, setCapabilities] = useState<VoiceCapabilities | null>(
		null,
	);
	const [recording, setRecording] = useState(false);
	const [transcript, setTranscript] = useState("");
	const [ttsInput, setTtsInput] = useState("");
	const [error, setError] = useState("");

	const refresh = useCallback(async () => {
		try {
			const caps = await getVoiceCapabilities();
			setCapabilities(caps);
			setRecording(caps.recording);
		} catch {
			setError("Couldn’t inspect offline voice capabilities.");
		}
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	async function handleStart() {
		setError("");
		try {
			await startVoiceRecording();
			setRecording(true);
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Offline voice recording unavailable.",
			);
		}
	}

	async function handleStop() {
		setError("");
		try {
			const preview = await stopVoiceRecording();
			setTranscript(preview);
			setRecording(false);
		} catch (err) {
			setRecording(false);
			setError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Couldn’t transcribe offline audio.",
			);
		}
	}

	async function handleCancel() {
		setError("");
		try {
			await cancelVoiceRecording();
		} finally {
			setRecording(false);
			setTranscript("");
		}
	}

	async function handleSpeak(event: React.FormEvent) {
		event.preventDefault();
		if (!ttsInput.trim()) return;
		setError("");
		try {
			await speakOfflineText(ttsInput);
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Offline speech synthesis unavailable.",
			);
		}
	}

	const sttReady = Boolean(capabilities?.sttAvailable);
	const ttsReady = Boolean(capabilities?.ttsAvailable);

	return (
		<section aria-label="Optional offline voice">
			<h2>Voice (offline)</h2>
			<p>
				Push-to-talk only (no always-listening, no disk recording persistence,
				no cloud speech fallback).
			</p>
			{capabilities?.reason && (!sttReady || !ttsReady) && (
				<p role="note">{capabilities.reason}</p>
			)}
			{recording && (
				<p role="status">Recording active (volatile memory only)</p>
			)}
			<div className="voice-controls">
				{!recording ? (
					<button type="button" disabled={!sttReady} onClick={handleStart}>
						<AudioLinesIcon size={16} />
						Start voice input
					</button>
				) : (
					<>
						<button type="button" onClick={handleStop}>
							<AudioLinesIcon size={16} active />
							Stop and preview
						</button>
						<button type="button" onClick={handleCancel}>
							Cancel recording
						</button>
					</>
				)}
			</div>
			{transcript && (
				<div>
					<label htmlFor="voice-transcript-preview">Transcript preview</label>
					<textarea
						id="voice-transcript-preview"
						rows={3}
						value={transcript}
						onChange={(e) => setTranscript(e.target.value)}
					/>
					<button type="button" onClick={() => setTranscript("")}>
						Discard transcript
					</button>
				</div>
			)}
			<form onSubmit={handleSpeak}>
				<label htmlFor="voice-tts-text">Read aloud offline</label>
				<input
					id="voice-tts-text"
					type="text"
					value={ttsInput}
					disabled={!ttsReady}
					onChange={(e) => setTtsInput(e.target.value)}
				/>
				<button type="submit" disabled={!ttsReady || !ttsInput.trim()}>
					Speak offline
				</button>
			</form>
			{error && <p role="alert">{error}</p>}
		</section>
	);
}

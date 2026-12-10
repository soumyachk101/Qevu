/**
 * [INPUT]: Native offline voice capabilities, volatile recording state, and transcript previews.
 * [OUTPUT]: Separate offline dictation and speech controls, including capability states and capture cleanup.
 * [POS]: Disables mic/TTS when no qualified offline engine is present; never enables always-listening.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { SettingsNotice } from "./SettingsNotice";
import { useCallback, useEffect, useRef, useState } from "react";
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
	const [checking, setChecking] = useState(true);
	const [capabilities, setCapabilities] = useState<VoiceCapabilities | null>(
		null,
	);
	const mounted = useRef(false);
	const ownsCapture = useRef(false);
	const [operation, setOperation] = useState<
		"start" | "stop" | "cancel" | "speak" | null
	>(null);
	const [recording, setRecording] = useState(false);
	const [transcript, setTranscript] = useState("");
	const [ttsInput, setTtsInput] = useState("");
	const [error, setError] = useState("");

	const refresh = useCallback(async () => {
		setChecking(true);
		setError("");
		try {
			const caps = await getVoiceCapabilities();
			setCapabilities(caps);
			setRecording(caps.recording);
		} catch {
			setCapabilities(null);
			setError("Couldn’t inspect offline voice capabilities.");
		} finally {
			setChecking(false);
		}
	}, []);

	useEffect(() => {
		mounted.current = true;
		void refresh();
		return () => {
			mounted.current = false;
			if (ownsCapture.current) {
				ownsCapture.current = false;
				void cancelVoiceRecording().catch(() => {});
			}
		};
	}, [refresh]);

	async function handleStart() {
		if (operation) return;
		setOperation("start");
		setError("");
		try {
			await startVoiceRecording();
			if (!mounted.current) {
				await cancelVoiceRecording();
				return;
			}
			ownsCapture.current = true;
			setRecording(true);
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Offline voice recording unavailable.",
			);
		} finally {
			setOperation(null);
		}
	}

	async function handleStop() {
		if (operation) return;
		setOperation("stop");
		setError("");
		try {
			const preview = await stopVoiceRecording();
			ownsCapture.current = false;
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
		} finally {
			setOperation(null);
		}
	}

	async function handleCancel() {
		if (operation) return;
		setOperation("cancel");
		setError("");
		try {
			await cancelVoiceRecording();
			ownsCapture.current = false;
			setRecording(false);
			setTranscript("");
		} catch {
			setError("Couldn’t cancel recording. Try again.");
		} finally {
			setOperation(null);
		}
	}

	async function handleSpeak(event: React.FormEvent) {
		event.preventDefault();
		if (operation || !ttsInput.trim()) return;
		setOperation("speak");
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
		} finally {
			setOperation(null);
		}
	}

	const sttReady = Boolean(capabilities?.sttAvailable);
	const ttsReady = Boolean(capabilities?.ttsAvailable);

	return (
		<section className="pref-stack" aria-label="Optional offline voice">
			<div className="pref-group">
				<div className="pref-row">
					<div className="pref-copy">
						<h4 id="settings-voice-input-heading" tabIndex={-1}>
							Voice input
						</h4>
						<p>
							Record only when you choose. Audio stays in memory; you can edit
							the transcript or discard it.
						</p>
					</div>
					<span
						className="pref-badge"
						data-tone={sttReady ? "success" : "neutral"}
					>
						{capabilities
							? sttReady
								? "Available"
								: "Unavailable"
							: error
								? "Status unknown"
								: "Checking…"}
					</span>
				</div>
				{capabilities?.reason && (!sttReady || !ttsReady) && (
					<p role="note">{capabilities.reason}</p>
				)}
				{recording && (
					<SettingsNotice kind="warning">
						Recording is active. Audio stays in memory.
					</SettingsNotice>
				)}
				<div className="voice-controls">
					{!recording ? (
						<button
							type="button"
							disabled={!sttReady || Boolean(operation)}
							onClick={handleStart}
						>
							<AudioLinesIcon size={16} />
							Start voice input
						</button>
					) : (
						<>
							<button
								type="button"
								disabled={Boolean(operation)}
								onClick={handleStop}
							>
								<AudioLinesIcon size={16} active />
								Stop and preview
							</button>
							<button
								type="button"
								disabled={Boolean(operation)}
								onClick={handleCancel}
							>
								Cancel recording
							</button>
						</>
					)}
				</div>
				{transcript && (
					<div className="pref-form">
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
			</div>
			<form className="pref-group pref-form" onSubmit={handleSpeak}>
				<div className="pref-row">
					<div className="pref-copy">
						<h4 id="settings-voice-output-heading" tabIndex={-1}>
							Spoken output
						</h4>
						<p>Listen to a short piece of text using an offline voice.</p>
					</div>
					<span
						className="pref-badge"
						data-tone={ttsReady ? "success" : "neutral"}
					>
						{capabilities
							? ttsReady
								? "Available"
								: "Unavailable"
							: error
								? "Status unknown"
								: "Checking…"}
					</span>
				</div>
				<label htmlFor="voice-tts-text">Read aloud offline</label>
				<input
					id="voice-tts-text"
					placeholder="Text to read aloud"
					type="text"
					value={ttsInput}
					disabled={!ttsReady}
					onChange={(e) => setTtsInput(e.target.value)}
				/>
				<button
					type="submit"
					disabled={!ttsReady || Boolean(operation) || !ttsInput.trim()}
				>
					Speak offline
				</button>
			</form>
			{error && (
				<SettingsNotice
					kind="error"
					retry={!capabilities && !checking ? () => void refresh() : undefined}
				>
					{error}
				</SettingsNotice>
			)}
		</section>
	);
}

/**
 * [INPUT]: Offline voice IPC supplies device support, capture status, transcripts and local speech synthesis.
 * [OUTPUT]: VoicePanel pairs explicit microphone controls and an editable transcript with a speech preview.
 * [POS]: SettingsPage mounts this panel while visible. Only this panel's recordings are polled and cancelled.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { AudioLinesIcon } from "./AudioLinesIcon";
import {
	cancelVoiceRecording,
	getVoiceCapabilities,
	getVoiceLiveStatus,
	speakOfflineText,
	startVoiceRecording,
	stopVoiceRecording,
	type VoiceCapabilities,
	type VoiceLiveStatus,
} from "./lib/ipc/voice";
import { Button, SettingsGroup, SettingsRow } from "./ui/primitives";
import "./voice-panel.css";

const speechLimit = 2000;
type VoiceAction = "start" | "stop" | "cancel" | "speak";

export function VoicePanel() {
	const [capabilities, setCapabilities] = useState<VoiceCapabilities | null>(
		null,
	);
	const [lookupFailed, setLookupFailed] = useState(false);
	const [recording, setRecording] = useState(false);
	const [live, setLive] = useState<VoiceLiveStatus | null>(null);
	const [transcript, setTranscript] = useState<string | null>(null);
	const [ttsInput, setTtsInput] = useState("");
	const [pending, setPending] = useState<VoiceAction | null>(null);
	const [inputError, setInputError] = useState("");
	const [outputError, setOutputError] = useState("");
	const mounted = useRef(false);
	const owned = useRef(false);

	const refresh = useCallback(async () => {
		setLookupFailed(false);
		setCapabilities(null);
		try {
			setCapabilities(await getVoiceCapabilities());
		} catch {
			setLookupFailed(true);
		}
	}, []);

	useEffect(() => {
		mounted.current = true;
		void refresh();
		return () => {
			mounted.current = false;
			if (owned.current) void cancelVoiceRecording().catch(() => {});
		};
	}, [refresh]);

	useEffect(() => {
		if (!recording || pending) return;
		let disposed = false;
		let timer: number;
		async function poll() {
			try {
				const status = await getVoiceLiveStatus();
				if (disposed) return;
				if (!status.recording) {
					owned.current = false;
					setRecording(false);
					setLive(null);
					setInputError(
						status.error || "Recording ended unexpectedly. Try again.",
					);
					return;
				}
				setLive(status);
			} catch {
				if (disposed) return;
				// A failed status read does not mean the microphone stopped.
				setLive(null);
			}
			timer = window.setTimeout(poll, 120);
		}
		timer = window.setTimeout(poll, 120);
		return () => {
			disposed = true;
			window.clearTimeout(timer);
		};
	}, [recording, pending]);

	async function run(action: VoiceAction) {
		if (pending) return;
		setPending(action);
		const setError = action === "speak" ? setOutputError : setInputError;
		setError("");
		try {
			switch (action) {
				case "start":
					await startVoiceRecording();
					if (!mounted.current) {
						await cancelVoiceRecording();
						return;
					}
					owned.current = true;
					setRecording(true);
					setTranscript(null);
					setLive(null);
					break;
				case "stop":
					setTranscript((await stopVoiceRecording()).trim());
					break;
				case "cancel":
					await cancelVoiceRecording();
					owned.current = false;
					setRecording(false);
					setLive(null);
					break;
				case "speak":
					await speakOfflineText(ttsInput);
					break;
			}
		} catch (err) {
			const message =
				err instanceof Error ? err.message : typeof err === "string" ? err : "";
			setError(
				message ||
					(action === "speak"
						? "Couldn’t read this text aloud offline. Try again."
						: "Couldn’t complete dictation. Check microphone access and try again."),
			);
		} finally {
			if (action === "stop") {
				owned.current = false;
				setRecording(false);
				setLive(null);
			}
			setPending(null);
		}
	}

	const offline =
		capabilities?.cloudFallbackBlocked && !capabilities.alwaysListening;
	const sttReady = offline && capabilities.sttAvailable;
	const ttsReady = offline && capabilities.ttsAvailable;
	const inChat = capabilities?.recording;
	const busy = pending !== null;
	const checking = !capabilities && !lookupFailed;
	const reason =
		capabilities && !offline
			? "Qevu couldn’t confirm that voice runs offline and listens only on request."
			: capabilities?.reason;
	const length = Array.from(ttsInput).length;
	const tooLong = length > speechLimit;
	const canSpeak =
		ttsReady && !busy && !recording && !inChat && !tooLong && !!ttsInput.trim();

	function speechHelp() {
		if (checking) return "Checking for a local voice…";
		if (lookupFailed) return "Check device support again to enable speech.";
		if (!ttsReady) {
			if (sttReady && reason) return reason;
			return "Offline speech output is unavailable on this device.";
		}
		if (recording || inChat) return "Finish recording before playing speech.";
		return "Your device reads this text offline.";
	}

	function microphoneStatus() {
		if (checking)
			return <span role="status">Checking offline speech support…</span>;
		if (lookupFailed)
			return <span role="alert">Couldn’t check offline speech support.</span>;
		if (inChat) return "Finish the active recording in chat first.";
		if (!sttReady)
			return (
				<span role="note">
					{reason || "Offline dictation is unavailable on this device."}
				</span>
			);
		if (pending === "start")
			return (
				<span role="status">Waiting for microphone and speech access…</span>
			);
		if (pending === "stop")
			return <span role="status">Preparing your transcript…</span>;
		if (pending === "cancel")
			return <span role="status">Discarding recording…</span>;
		if (recording) {
			return (
				<>
					<span role="status">Recording active (volatile memory only)</span>
					{live && Number.isFinite(live.level) && (
						<meter
							aria-label="Microphone level"
							min={0}
							max={100}
							value={live.level}
						/>
					)}
				</>
			);
		}
		return "Allow microphone and speech access when prompted. Stop to review your transcript.";
	}

	return (
		<section className="qv-voice-panel" aria-label="Optional offline voice">
			<SettingsGroup
				title="Dictation"
				description="Audio stays in volatile memory only. Leaving this page discards a recording started here."
			>
				<SettingsRow
					label={
						<span className="qv-voice-mic" data-recording={recording}>
							<AudioLinesIcon size={18} />
							Microphone
						</span>
					}
					description={microphoneStatus()}
				>
					{recording ? (
						<>
							<Button
								variant="primary"
								disabled={busy}
								onClick={() => run("stop")}
							>
								Stop and preview
							</Button>
							<Button disabled={busy} onClick={() => run("cancel")}>
								Cancel recording
							</Button>
						</>
					) : (
						<>
							<Button
								variant="primary"
								disabled={busy || !sttReady || inChat}
								onClick={() => run("start")}
							>
								Start voice input
							</Button>
							{!checking && (!sttReady || inChat) && (
								<Button disabled={busy} onClick={refresh}>
									Check again
								</Button>
							)}
						</>
					)}
				</SettingsRow>
				{(inputError || live?.error) && (
					<p role="alert">{inputError || live?.error}</p>
				)}
				{(recording || transcript !== null) && (
					<div className="qv-voice-transcript">
						<SettingsRow
							label="Transcript preview"
							htmlFor="voice-transcript-preview"
						>
							<textarea
								id="voice-transcript-preview"
								rows={3}
								readOnly={recording}
								placeholder={
									recording ? "Listening for speech…" : "No text to preview."
								}
								value={
									recording
										? (live?.partialTranscript ?? "")
										: (transcript ?? "")
								}
								onChange={(event) => setTranscript(event.target.value)}
							/>
							{!recording && (
								<div className="qv-voice-footer">
									<span className="qv-description" role="status">
										{transcript
											? "Edit or copy the text here."
											: "Try recording again."}
									</span>
									<Button onClick={() => setTranscript(null)}>
										Discard transcript
									</Button>
								</div>
							)}
						</SettingsRow>
					</div>
				)}
			</SettingsGroup>

			<SettingsGroup title="Speech output">
				<form
					onSubmit={(event) => {
						event.preventDefault();
						if (canSpeak) void run("speak");
					}}
				>
					<SettingsRow label="Text to read aloud" htmlFor="voice-tts-text">
						<textarea
							id="voice-tts-text"
							rows={3}
							placeholder={
								ttsReady
									? "Type or paste a sentence to hear it offline."
									: undefined
							}
							value={ttsInput}
							disabled={!ttsReady || pending === "speak"}
							aria-describedby={
								tooLong ? "voice-speech-help voice-length" : "voice-speech-help"
							}
							aria-invalid={tooLong}
							onChange={(event) => {
								setTtsInput(event.target.value);
								setOutputError("");
							}}
						/>
						<div className="qv-voice-footer">
							<span id="voice-speech-help" className="qv-description">
								{speechHelp()}
							</span>
							{ttsReady && (
								<span
									id="voice-length"
									className="qv-description"
									role={tooLong ? "alert" : undefined}
								>
									{tooLong
										? "Limit speech to 2,000 characters."
										: `${length} / ${speechLimit}`}
								</span>
							)}
							{sttReady && !ttsReady && !inChat && (
								<Button disabled={busy || recording} onClick={refresh}>
									Check again
								</Button>
							)}
							<Button type="submit" disabled={!canSpeak}>
								{pending === "speak" ? "Starting speech…" : "Speak offline"}
							</Button>
						</div>
					</SettingsRow>
					{outputError && <p role="alert">{outputError}</p>}
				</form>
			</SettingsGroup>
		</section>
	);
}

/**
 * [INPUT]: ChatWorkspace supplies run status, draft validity, dictation state and callbacks.
 * [OUTPUT]: ComposerActions gates submission during dictation. VoiceStatus presents microphone feedback and recovery.
 * [POS]: The enclosing form submits the draft. Only ChatWorkspace calls native commands.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { type CSSProperties, useRef } from "react";
import { AudioLinesIcon, type AudioLinesIconHandle } from "../AudioLinesIcon";
import type { SettingsSection } from "../SettingsPage";
import { Button, IconButton } from "../ui/primitives";

export type RunPhase =
	| "idle"
	| "starting"
	| "streaming"
	| "stopping"
	| "refreshing";

type ComposerActionsProps = {
	phase: RunPhase;
	disabled: boolean;
	hasText: boolean;
	voiceStarting: boolean;
	voiceRecording: boolean;
	onRetry?: () => void;
	onToggleAudio: () => void;
	onStop: () => void;
};

export function ComposerActions({
	phase,
	disabled,
	hasText,
	voiceStarting,
	voiceRecording,
	onRetry,
	onToggleAudio,
	onStop,
}: ComposerActionsProps) {
	const canSubmit = !disabled && !voiceStarting && !voiceRecording;
	const voiceIcon = useRef<AudioLinesIconHandle>(null);
	return (
		<div className="chat-actions">
			{phase === "idle" && onRetry && (
				<Button variant="quiet" disabled={!canSubmit} onClick={onRetry}>
					Retry message
				</Button>
			)}
			<IconButton
				className={
					voiceRecording ? "voice-mode-btn is-recording" : "voice-mode-btn"
				}
				label={voiceRecording ? "Stop audio recording" : "Audio mode"}
				aria-pressed={voiceRecording}
				title={
					voiceRecording
						? "Finish dictation and insert into prompt"
						: "Start on-device voice dictation"
				}
				disabled={
					phase !== "idle" || (disabled && !voiceRecording) || voiceStarting
				}
				onMouseEnter={() => voiceIcon.current?.startAnimation()}
				onMouseLeave={() => voiceIcon.current?.stopAnimation()}
				onClick={onToggleAudio}
			>
				<AudioLinesIcon ref={voiceIcon} size={18} active={voiceRecording} />
			</IconButton>
			{phase === "idle" ? (
				<IconButton
					label="Send"
					title="Send (Enter)"
					type="submit"
					variant="primary"
					className="send-response"
					disabled={!canSubmit || !hasText}
				>
					<svg
						width="18"
						height="18"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="2.25"
						strokeLinecap="round"
						strokeLinejoin="round"
						aria-hidden="true"
					>
						<path d="M12 19V5m-7 7 7-7 7 7" />
					</svg>
					<span className="sr-only">Send</span>
				</IconButton>
			) : (
				<IconButton
					label="Stop"
					title="Stop (Escape)"
					variant="primary"
					className="stop-response"
					disabled={phase !== "streaming"}
					onClick={onStop}
				>
					<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
						<rect
							x="2"
							y="2"
							width="12"
							height="12"
							rx="2"
							fill="currentColor"
						/>
					</svg>
					<span className="sr-only">Stop</span>
				</IconButton>
			)}
		</div>
	);
}

export function VoiceStatus({
	voiceStarting,
	voiceRecording,
	voiceLevel,
	voicePartial,
	voiceError,
	onCancel,
	onDone,
	onOpenSettings,
	onDismiss,
}: {
	voiceStarting: boolean;
	voiceRecording: boolean;
	voiceLevel: number;
	voicePartial: string;
	voiceError: string;
	onCancel: () => void;
	onDone: () => void;
	onOpenSettings?: (section?: SettingsSection) => void;
	onDismiss: () => void;
}) {
	return (
		<>
			{voiceStarting && (
				<div className="voice-live-bar is-starting" role="status">
					<div className="voice-live-left">
						<span className="voice-live-dot" aria-hidden="true" />
						<span className="voice-live-text">
							Starting on-device microphone…
						</span>
					</div>
				</div>
			)}
			{voiceRecording && (
				<div className="voice-live-bar" role="status" aria-live="polite">
					<div className="voice-live-left">
						<span className="voice-live-dot" aria-hidden="true" />
						<div
							className="voice-eq-bars"
							style={
								{
									"--voice-level": `${Math.max(14, voiceLevel)}%`,
								} as CSSProperties
							}
							aria-hidden="true"
						>
							<span className="voice-eq-bar" />
							<span className="voice-eq-bar" />
							<span className="voice-eq-bar" />
							<span className="voice-eq-bar" />
							<span className="voice-eq-bar" />
						</div>
						<span className="voice-live-text">
							{voicePartial || "Listening on device…"}
						</span>
					</div>
					<div className="voice-live-actions">
						<button
							type="button"
							className="voice-cancel-btn"
							onClick={onCancel}
						>
							Cancel
						</button>
						<button type="button" className="voice-done-btn" onClick={onDone}>
							Done
						</button>
					</div>
				</div>
			)}
			{voiceError && !voiceRecording && (
				<div className="voice-error-bar" role="alert">
					<span>{voiceError}</span>
					<div className="voice-live-actions">
						{onOpenSettings && (
							<button
								type="button"
								className="voice-cancel-btn"
								onClick={() => onOpenSettings("voice")}
							>
								Voice settings
							</button>
						)}
						<button
							type="button"
							className="voice-cancel-btn"
							aria-label="Dismiss voice notice"
							onClick={onDismiss}
						>
							Dismiss
						</button>
					</div>
				</div>
			)}
		</>
	);
}

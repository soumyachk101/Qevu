// @vitest-environment jsdom
/**
 * [INPUT]: VoicePanel rendered with offline-disabled vs offline-fixture capabilities.
 * [OUTPUT]: Verifies blocked cloud fallback UI, visible recording indicator, cancel discard, and transcript preview.
 * [POS]: Tests LUM-13 frontend state machine cleanly at the native command boundary.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VoicePanel } from "./VoicePanel";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const native = vi.mocked(invoke);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function control(label: string) {
	const found = Array.from(container.querySelectorAll("button")).find(
		(btn) => btn.textContent === label,
	);
	if (!found) throw new Error(`Missing button ${label}`);
	return found;
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	native.mockReset();
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

it("disables recording and TTS with explicit reason when offline model is absent", async () => {
	native.mockResolvedValue({
		sttAvailable: false,
		ttsAvailable: false,
		cloudFallbackBlocked: true,
		alwaysListening: false,
		recording: false,
		reason: "Offline voice is disabled: no qualified local STT/TTS engine.",
	});

	await act(async () => root.render(<VoicePanel />));
	expect((control("Start voice input") as HTMLButtonElement).disabled).toBe(
		true,
	);
	expect((control("Speak offline") as HTMLButtonElement).disabled).toBe(true);
	expect(container.querySelector('[role="note"]')?.textContent).toContain(
		"Offline voice is disabled",
	);
});

it("shows recording indicator, previews transcript on stop, and discards on cancel", async () => {
	native.mockImplementation(async (cmd) => {
		switch (cmd) {
			case "voice_capabilities":
				return {
					sttAvailable: true,
					ttsAvailable: true,
					cloudFallbackBlocked: true,
					alwaysListening: false,
					recording: false,
					reason: "",
				};
			case "voice_start_recording":
				return;
			case "voice_stop_recording":
				return "hello offline transcript";
			case "voice_cancel_recording":
				return;
			default:
				throw new Error(`Unexpected command ${cmd}`);
		}
	});

	await act(async () => root.render(<VoicePanel />));
	await act(async () => control("Start voice input").click());
	expect(container.querySelector('[role="status"]')?.textContent).toContain(
		"Recording is active. Audio stays in memory.",
	);

	await act(async () => control("Stop and preview").click());
	const textarea = container.querySelector(
		"#voice-transcript-preview",
	) as HTMLTextAreaElement;
	expect(textarea.value).toBe("hello offline transcript");

	await act(async () => control("Start voice input").click());
	await act(async () => control("Cancel recording").click());
	expect(container.querySelector('[role="status"]')).toBeNull();
	expect(container.querySelector("#voice-transcript-preview")).toBeNull();
});

it("discards a recording started in Settings when its screen closes", async () => {
	native.mockImplementation(async (cmd) =>
		cmd === "voice_capabilities"
			? {
					sttAvailable: true,
					ttsAvailable: false,
					recording: false,
					reason: "",
					cloudFallbackBlocked: true,
					alwaysListening: false,
				}
			: undefined,
	);
	await act(async () => root.render(<VoicePanel />));
	await act(async () => control("Start voice input").click());
	await act(async () => root.render(null));
	expect(native).toHaveBeenCalledWith("voice_cancel_recording");
});

it("does not cancel a recording it did not start", async () => {
	native.mockResolvedValue({
		sttAvailable: true,
		ttsAvailable: false,
		recording: true,
		reason: "",
		cloudFallbackBlocked: true,
		alwaysListening: false,
	});
	await act(async () => root.render(<VoicePanel />));
	await act(async () => root.render(null));
	expect(native).not.toHaveBeenCalledWith("voice_cancel_recording");
});

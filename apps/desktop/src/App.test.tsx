// @vitest-environment jsdom
/**
 * [INPUT]: React DOM renders App with an explicitly mocked IPC transport.
 * [OUTPUT]: Tests metadata retry and access to chat and local model setup.
 * [POS]: Renderer interaction test at the native command boundary.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { App } from "./App";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

vi.mock("./lib/ipc/chat", () => ({ listChats: async () => [] }));
vi.mock("./lib/ipc/models", () => ({ listModels: async () => [] }));
vi.mock("./lib/ipc/projects", () => ({ listProjects: async () => [] }));
vi.mock("./lib/ipc/tools", () => ({
	listTools: async () => [],
	listSelectedToolFiles: async () => [],
}));
vi.mock("./lib/ipc/backup", () => ({ listBackups: async () => [] }));
vi.mock("./lib/ipc/voice", () => ({
	getVoiceCapabilities: async () => ({
		sttAvailable: false,
		ttsAvailable: false,
		cloudFallbackBlocked: true,
		alwaysListening: false,
		recording: false,
		reason: "Offline voice is disabled.",
	}),
}));

it("retries failed IPC and displays the returned host metadata", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	const root = createRoot(container);
	const fixture = {
		productName: "Qevu",
		version: "0.2.0",
		platform: "windows",
		arch: "x86_64",
	};
	vi.mocked(invoke)
		.mockRejectedValueOnce(new Error("IPC unavailable"))
		.mockResolvedValueOnce(fixture);
	try {
		await act(async () => root.render(<App />));
		const button = Array.from(container.querySelectorAll("button")).find(
			(control) => control.textContent === "Try again",
		);
		expect(button?.textContent).toBe("Try again");
		await act(async () => button?.click());
		expect(container.querySelector("output")?.textContent).toBe(
			"Qevu 0.2.0 · windows (x86_64)",
		);
		expect(container.querySelector("h2")?.textContent).toBe("Chat");
		const setup = container.querySelector("details");
		expect(setup?.querySelector("summary")?.textContent).toBe("Local models");
		expect(setup?.open).toBe(true);
		await act(async () => setup?.querySelector("summary")?.click());
		expect(setup?.open).toBe(false);
		expect(setup?.querySelector("h2")?.textContent).toBe("Local models");
		expect(container.textContent).not.toContain("Try again");
		expect(invoke).toHaveBeenCalledTimes(2);
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
	}
});

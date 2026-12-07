// @vitest-environment jsdom
/**
 * [INPUT]: React DOM renders App with an explicitly mocked IPC transport.
 * [OUTPUT]: Tests metadata retry, separation of main Gemini chat workspace vs Settings page, and tab/Escape navigation.
 * [POS]: Renderer interaction test at the native command boundary.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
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

it("retries failed IPC and keeps model downloads off the main chat page", async () => {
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
		expect(container.querySelector("#chat-heading")?.textContent).toBe("Chat");
		expect(
			container
				.querySelector(".workspace-chat")
				?.classList.contains("is-hidden"),
		).toBe(false);
		expect(
			container
				.querySelector(".settings-view")
				?.classList.contains("is-hidden"),
		).toBe(true);
		expect(container.textContent).not.toContain("Try again");
		expect(invoke).toHaveBeenCalledTimes(2);
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
	}
});

it("opens the dedicated Settings page, switches option sections, and returns to Chat", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	vi.mocked(invoke).mockResolvedValue({
		productName: "Qevu",
		version: "0.2.0",
		platform: "macos",
		arch: "aarch64",
	});
	try {
		await act(async () => root.render(<App />));
		const settingsButton = container.querySelector(
			".sidebar-settings-btn",
		) as HTMLButtonElement | null;
		expect(settingsButton).not.toBeNull();

		await act(async () => settingsButton?.click());
		const settingsView = container.querySelector(
			".settings-view",
		) as HTMLElement | null;
		expect(settingsView?.classList.contains("is-hidden")).toBe(false);
		expect(
			container
				.querySelector(".workspace-chat")
				?.classList.contains("is-hidden"),
		).toBe(true);

		const navBtn = (label: string) =>
			Array.from(container.querySelectorAll(".settings-nav-item")).find(
				(btn) => btn.textContent === label,
			) as HTMLButtonElement | undefined;

		await act(async () => navBtn("Projects & sources")?.click());
		expect(navBtn("Projects & sources")?.getAttribute("aria-current")).toBe(
			"page",
		);
		expect(
			container.querySelector(".settings-panel:not(.is-hidden) h3")
				?.textContent,
		).toBe("Projects & sources");

		await act(async () => navBtn("Local models")?.click());
		expect(navBtn("Local models")?.getAttribute("aria-current")).toBe("page");
		expect(
			container.querySelector(".settings-panel:not(.is-hidden) h3")
				?.textContent,
		).toBe("Local models");

		await act(async () => navBtn("Updates & restart")?.click());
		expect(navBtn("Updates & restart")?.getAttribute("aria-current")).toBe(
			"page",
		);
		expect(
			container.querySelector(".settings-panel:not(.is-hidden) h3")
				?.textContent,
		).toBe("Updates & restart");

		await act(async () => {
			settingsView?.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			);
		});
		expect(settingsView?.classList.contains("is-hidden")).toBe(true);
		expect(
			container
				.querySelector(".workspace-chat")
				?.classList.contains("is-hidden"),
		).toBe(false);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

// @vitest-environment jsdom
/**
 * [INPUT]: React DOM renders App with an explicitly mocked IPC transport.
 * [OUTPUT]: Tests metadata retry, separation of chat workspace vs Settings page, and tab/Escape navigation.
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
	let appInfoRequests = 0;
	vi.mocked(invoke).mockImplementation(async (command) => {
		if (command !== "app_info") return [];
		if (++appInfoRequests === 1) throw new Error("IPC unavailable");
		return fixture;
	});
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
		expect(container.querySelector(".host-error-banner")).toBeNull();
		expect(container.querySelector(".header-update-btn")).toBeNull();
		expect(
			vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "app_info"),
		).toHaveLength(2);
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

it("auto-detects new releases and triggers Update & Restart directly from the main page", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	const root = createRoot(container);
	const asset = {
		name: "Qevu_0.3.0_aarch64-unsigned.app.tar.gz",
		url: "https://github.com/soumyachk101/Qevu/releases/download/v0.3.0/Qevu_0.3.0_aarch64-unsigned.app.tar.gz",
		bytes: 34_000_000,
		sha256: "b".repeat(64),
	};
	vi.mocked(invoke).mockImplementation(async (cmd) => {
		switch (cmd) {
			case "app_info":
				return {
					productName: "Qevu",
					version: "0.2.1",
					platform: "macos",
					arch: "aarch64",
				};
			case "app_update_check":
				return {
					currentVersion: "0.2.1",
					latestVersion: "0.3.0",
					tag: "v0.3.0",
					title: "Qevu v0.3.0",
					publishedAt: "2026-12-08T12:00:00Z",
					notes: "Bug fixes",
					releaseUrl:
						"https://github.com/soumyachk101/Qevu/releases/tag/v0.3.0",
					updateAvailable: true,
					asset,
				};
			case "app_update_install":
				return {
					version: "0.3.0",
					filePath: "/Applications/Qevu.app",
					sha256: asset.sha256,
					appliedToAppBundle: true,
					requiresRestart: true,
					message: "Restart to finish updating.",
				};
			case "app_restart":
				return;
			default:
				return undefined;
		}
	});
	try {
		await act(async () => root.render(<App />));
		expect(invoke).toHaveBeenCalledWith("app_update_check", { silent: true });
		const mainUpdateBtn = container.querySelector(
			".header-update-btn",
		) as HTMLButtonElement | null;
		expect(mainUpdateBtn?.textContent).toContain("Update & Restart · v0.3.0");

		await act(async () => mainUpdateBtn?.click());
		expect(invoke).toHaveBeenCalledWith("app_update_install", {
			latestVersion: "0.3.0",
			asset,
		});
		expect(invoke).toHaveBeenCalledWith("app_restart");
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

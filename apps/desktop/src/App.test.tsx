// @vitest-environment jsdom
/**
 * [INPUT]: React DOM renders App with an explicitly mocked IPC transport.
 * [OUTPUT]: Covers retry, routing, startup preferences, model selection and transfer recovery.
 * [POS]: Renderer interaction test at the native command boundary.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	CatalogRow,
	ModelProgress,
	SelectionEvent,
} from "./lib/ipc/models";
import { App } from "./App";

vi.mock("@tauri-apps/api/core", () => ({
	invoke: vi.fn(),
	Channel: class {},
}));

vi.mock("./lib/ipc/projects", () => ({ listProjects: async () => [] }));
vi.mock("./lib/ipc/tools", () => ({
	listTools: async () => [],
	listSelectedToolFiles: async () => [],
}));
vi.mock("./lib/ipc/backup", () => ({
	listBackups: async () => [],
	listBranches: async () => [],
}));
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

const host = {
	productName: "Qevu",
	version: "0.2.0",
	platform: "macos",
	arch: "aarch64",
};
const preferences = { appearance: "system", autoCheckUpdates: false };
const stopped = { status: "stopped", activeModelId: null, loadedModelId: null };

function fixtureCommand(command: string) {
	switch (command) {
		case "app_info":
			return host;
		case "preferences_get":
			return preferences;
		case "model_active":
			return stopped;
		case "model_catalog":
		case "chat_list":
		case "chat_history":
			return [];
		default:
			throw new Error(`Unexpected command ${command}`);
	}
}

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
	let attempts = 0;
	vi.mocked(invoke).mockImplementation(async (cmd) => {
		if (cmd !== "app_info") return fixtureCommand(cmd);
		attempts++;
		if (attempts === 1) throw new Error("IPC unavailable");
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
		expect(container.textContent).not.toContain("Try again");
		expect(container.querySelector(".header-update-btn")).toBeNull();
		expect(
			vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "app_info"),
		).toHaveLength(2);
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
	}
});

it("routes Chat, Projects, and Tools from the main sidebar and keeps Settings focused on configuration", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	vi.mocked(invoke).mockImplementation(async (cmd) => fixtureCommand(cmd));
	try {
		await act(async () => root.render(<App />));
		const workspaceNavBtn = (label: string) =>
			Array.from(container.querySelectorAll(".workspace-nav-btn")).find(
				(btn) => btn.querySelector("span")?.textContent?.trim() === label,
			) as HTMLButtonElement | undefined;

		expect(workspaceNavBtn("Chat")?.getAttribute("aria-current")).toBe("page");
		expect(workspaceNavBtn("Projects")).toBeDefined();
		expect(workspaceNavBtn("Tools")).toBeDefined();

		await act(async () => workspaceNavBtn("Projects")?.click());
		expect(workspaceNavBtn("Projects")?.getAttribute("aria-current")).toBe(
			"page",
		);
		expect(
			container
				.querySelector(".workspace-chat")
				?.classList.contains("is-hidden"),
		).toBe(true);
		expect(
			container
				.querySelector(".settings-view")
				?.classList.contains("is-hidden"),
		).toBe(true);
		expect(
			container.querySelector(".workspace-page-header h2")?.textContent,
		).toBe("Projects & sources");

		await act(async () => workspaceNavBtn("Tools")?.click());
		expect(workspaceNavBtn("Tools")?.getAttribute("aria-current")).toBe("page");
		expect(
			container.querySelector(".workspace-page-header h2")?.textContent,
		).toBe("Local tools");

		const settingsButton = container.querySelector(
			".window-navigation button:last-child",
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

		expect(navBtn("Projects & sources")).toBeUndefined();
		expect(navBtn("Tools & permissions")).toBeUndefined();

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
			case "preferences_get":
				return { ...preferences, autoCheckUpdates: true };
			default:
				return fixtureCommand(cmd);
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

describe("desktop state", () => {
	const native = vi.mocked(invoke);
	let container: HTMLDivElement;
	let root: ReturnType<typeof createRoot>;
	const text: CatalogRow = {
		id: "example/text",
		role: "text",
		name: "Text",
		publisher: "Example",
		quantization: "Q4",
		qualificationStatus: null,
		bytes: 500,
		license: "fixture",
		sha256: "a".repeat(64),
		status: { kind: "ready" },
	};

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		native.mockReset();
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		delete document.documentElement.dataset.theme;
		window.localStorage.clear();
		vi.unstubAllGlobals();
	});

	async function click(label: string) {
		const button = Array.from(container.querySelectorAll("button")).find(
			(node) =>
				node.textContent === label || node.getAttribute("aria-label") === label,
		);
		if (!button) throw new Error(`Missing button ${label}`);
		await act(async () => button.click());
	}

	it("imports legacy preferences, restores the host theme and rolls back a failed edit", async () => {
		window.localStorage.setItem("qevu.appearance.v1", "light");
		window.localStorage.setItem("qevu.autoUpdates.v1", "false");
		native.mockImplementation(async (cmd) => {
			if (cmd === "preferences_get")
				return { ...preferences, appearance: "dark" };
			if (cmd === "preferences_set") throw new Error("Storage");
			return fixtureCommand(cmd);
		});
		await act(async () => root.render(<App />));
		expect(native).toHaveBeenCalledWith("preferences_get", {
			legacy: { appearance: "light", autoCheckUpdates: false },
		});
		expect(document.documentElement.dataset.theme).toBe("dark");
		expect(native.mock.calls.some(([cmd]) => cmd === "app_update_check")).toBe(
			false,
		);
		await act(async () => {
			window.dispatchEvent(
				new KeyboardEvent("keydown", { key: ",", metaKey: true }),
			);
		});
		await click("Appearance");
		await act(async () => {
			container
				.querySelector<HTMLInputElement>('input[value="system"]')
				?.click();
		});
		expect(native).toHaveBeenCalledWith("preferences_set", { preferences });
		expect(document.documentElement.dataset.theme).toBe("dark");
		expect(container.textContent).toContain("Couldn’t save the appearance");
	});

	it("retries preferences without starting a launch check before consent is known", async () => {
		let failed = true;
		native.mockImplementation(async (cmd) => {
			if (cmd === "preferences_get" && failed) throw new Error("Storage");
			return fixtureCommand(cmd);
		});
		await act(async () => root.render(<App />));
		failed = false;
		await click("Retry preferences");
		expect(container.textContent).not.toContain("Couldn’t read preferences");
		expect(native.mock.calls.some(([cmd]) => cmd === "app_update_check")).toBe(
			false,
		);
	});

	it("retires a delayed saved list when the shell switches to temporary chat", async () => {
		let finish!: () => void;
		native.mockImplementation(async (cmd, args) => {
			if (cmd === "chat_list") {
				if ((args as { temporary: boolean }).temporary) return [];
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
				return [{ id: "saved", title: "Saved conversation" }];
			}
			return fixtureCommand(cmd);
		});
		await act(async () => root.render(<App />));
		await act(async () => {
			container
				.querySelector<HTMLInputElement>(".temporary-toggle input")
				?.click();
		});
		await act(async () => finish());
		expect(container.textContent).toContain("No temporary chats yet.");
		expect(container.textContent).not.toContain("Saved conversation");
		expect(native.mock.calls.some(([cmd]) => cmd === "chat_history")).toBe(
			false,
		);
	});

	it("does not activate a stored preference for a file that fails verification", async () => {
		native.mockImplementation(async (cmd) => {
			if (cmd === "model_catalog")
				return [{ ...text, status: { kind: "corrupt" } }];
			if (cmd === "model_active") return { ...stopped, activeModelId: text.id };
			return fixtureCommand(cmd);
		});
		await act(async () => root.render(<App />));
		expect(container.querySelector(".welcome")?.textContent).toContain(
			"Choose your first model",
		);
		expect(
			container.querySelector("select[aria-label='Chat model']"),
		).toBeNull();
		await click("Open model library");
		expect(container.querySelector(".qv-model-title span")).toBeNull();
		expect(container.querySelector(".qv-model-library")?.textContent).toContain(
			"Corrupt file",
		);
		expect(
			native.mock.calls.some(([command]) => command === "model_select"),
		).toBe(false);
	});

	it("restores calendar groups from saved timestamps after a relaunch", async () => {
		const yesterday = new Date();
		yesterday.setDate(yesterday.getDate() - 1);
		native.mockImplementation(async (cmd) => {
			if (cmd === "chat_list")
				return [
					{ id: "old", title: "Earlier", updatedAt: yesterday.getTime() },
				];
			if (cmd === "chat_history" || cmd === "branch_list") return [];
			return fixtureCommand(cmd);
		});
		await act(async () => root.render(<App />));
		expect(
			container.querySelector(".conversation-groups")?.textContent,
		).toContain("Yesterday");
	});

	it("shares a confirmed selection and excludes the projector from chat", async () => {
		const second = { ...text, id: "example/second", name: "Second" };
		const projector = { ...text, id: "projector", role: "projector" };
		const selected = {
			activeModelId: second.id,
			loadedModelId: second.id,
			status: "ready",
		};
		let finish!: () => void;
		native.mockImplementation(async (cmd, args) => {
			if (cmd === "model_catalog") return [text, second, projector];
			if (cmd === "model_active") return { ...stopped, activeModelId: text.id };
			if (cmd === "model_select") {
				const { events } = args as {
					events: { onmessage(event: SelectionEvent): void };
				};
				events.onmessage({ kind: "loading", modelId: second.id });
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
				events.onmessage({ kind: "ready", modelId: second.id });
				return selected;
			}
			return fixtureCommand(cmd);
		});
		await act(async () => root.render(<App />));
		const picker = container.querySelector<HTMLSelectElement>(
			'select[aria-label="Chat model"]',
		);
		if (!picker) throw new Error("Expected chat picker");
		expect(picker.options).toHaveLength(2);
		await act(async () => {
			picker.value = second.id;
			picker.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(picker.value).toBe(text.id);
		expect(picker.disabled).toBe(true);
		await act(async () => finish());
		expect(picker.value).toBe(second.id);
		await click("Open model library");
		expect(
			container.querySelector(".settings-panel")?.getAttribute("data-section"),
		).toBe("models");
		expect(
			container.querySelector(".qv-model-title:has(span)")?.textContent,
		).toContain("Second");
	});

	it("requires an explicit install, ignores unrelated progress and retires cancelled channels", async () => {
		let row: CatalogRow = { ...text, status: { kind: "missing" } };
		let channel!: { onmessage(event: ModelProgress): void };
		let end!: (reason: string) => void;
		native.mockImplementation(async (cmd, args) => {
			if (cmd === "model_catalog") return [row];
			if (cmd === "model_download") {
				channel = (args as { progress: typeof channel }).progress;
				return new Promise<void>((_, reject) => {
					end = reject;
				});
			}
			if (cmd === "model_cancel") {
				row = { ...text, status: { kind: "partial", bytes: 90 } };
				end("Cancelled");
				return;
			}
			return fixtureCommand(cmd);
		});
		await act(async () => root.render(<App />));
		await click("Open model library");
		expect(native.mock.calls.some(([cmd]) => cmd === "model_download")).toBe(
			false,
		);
		await click("Install");
		const event: ModelProgress = {
			modelId: text.id,
			role: "text",
			phase: "downloading",
			completed: 90,
			total: 500,
		};
		await act(async () =>
			channel.onmessage({ ...event, modelId: "different" }),
		);
		expect(container.querySelector("progress")).toBeNull();
		await act(async () => channel.onmessage(event));
		expect(container.querySelector("progress")?.value).toBe(90);
		await click("Cancel");
		expect(native).toHaveBeenCalledWith("model_cancel", { id: text.id });
		await act(async () => channel.onmessage({ ...event, completed: 450 }));
		expect(container.querySelector("progress")?.value).toBe(90);
		expect(container.textContent).toContain("Resume");
	});
});

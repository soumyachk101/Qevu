// @vitest-environment jsdom
/**
 * [INPUT]: UpdatesPanel rendered with mocked Tauri update/restart commands.
 * [OUTPUT]: Verifies update checks, single-click Update & Restart download + SHA-256 verification + app restart.
 * [POS]: Component test for Settings -> Updates & restart.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UpdatesPanel } from "./UpdatesPanel";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

it("checks GitHub releases and completes one-click Update & Restart", async () => {
	const asset = {
		name: "Qevu_0.3.0_aarch64-unsigned.app.tar.gz",
		url: "https://github.com/soumyachk101/Qevu/releases/download/v0.3.0/Qevu_0.3.0_aarch64-unsigned.app.tar.gz",
		bytes: 34_000_000,
		sha256: "a".repeat(64),
	};
	vi.mocked(invoke).mockImplementation(async (cmd) => {
		if (cmd === "app_update_check") {
			return {
				currentVersion: "0.2.1",
				latestVersion: "0.3.0",
				tag: "v0.3.0",
				title: "Qevu v0.3.0",
				publishedAt: "2026-12-08T12:00:00Z",
				notes: "Polished UI and updater support.",
				releaseUrl: "https://github.com/soumyachk101/Qevu/releases/tag/v0.3.0",
				updateAvailable: true,
				asset,
			};
		}
		if (cmd === "app_update_install") {
			return {
				version: "0.3.0",
				filePath: "/Applications/Qevu.app",
				sha256: asset.sha256,
				appliedToAppBundle: true,
				requiresRestart: true,
				message:
					"Verified Qevu v0.3.0 installed. Restart Qevu to finish updating.",
			};
		}
		if (cmd === "app_restart") {
			return;
		}
		throw new Error(`Unexpected command ${cmd}`);
	});

	await act(async () => root.render(<UpdatesPanel currentVersion="0.2.1" />));

	const btn = (label: string) =>
		Array.from(container.querySelectorAll("button")).find(
			(b) => b.textContent === label,
		);

	await act(async () => btn("Check now")?.click());
	expect(container.textContent).toContain("New release v0.3.0");
	expect(container.textContent).toContain("Polished UI and updater support.");

	await act(async () => btn("Update & Restart")?.click());
	expect(invoke).toHaveBeenCalledWith("app_update_install", {
		latestVersion: "0.3.0",
		asset,
	});
	expect(invoke).toHaveBeenCalledWith("app_restart");
});

it("does not imply the installed version is current before a check", async () => {
	await act(async () => root.render(<UpdatesPanel currentVersion="0.2.1" />));
	expect(container.querySelector(".updates-status-pill")?.textContent).toBe(
		"Not checked yet",
	);
	expect(invoke).not.toHaveBeenCalled();
});

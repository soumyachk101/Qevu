// @vitest-environment jsdom
/**
 * [INPUT]: BackupPanel rendered against mocked native backup commands.
 * [OUTPUT]: Verifies encrypted creation, explicit confirmation before replacement, and restore outcomes.
 * [POS]: Validates LUM-15 renderer backup/restore workflow and error surfacing.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BackupPanel } from "./BackupPanel";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const native = vi.mocked(invoke);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function setInput(el: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(
		HTMLInputElement.prototype,
		"value",
	)?.set;
	setter?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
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

it("creates and restores encrypted backups and reports errors safely", async () => {
	let listed = false;
	const onRestored = vi.fn();
	native.mockImplementation(async (name, args) => {
		const input = (args ?? {}) as Record<string, unknown>;
		if (name === "backup_list") {
			return listed
				? [
						{
							archiveName: "nightly.qvbak",
							bytes: 2048,
							modifiedAtMs: 100,
						},
					]
				: [];
		}
		if (name === "backup_export") {
			listed = true;
			expect(input.archiveName).toBe("nightly");
			expect(input.passphrase).toBe("correct-passphrase-123");
			return {
				archiveName: "nightly.qvbak",
				manifest: {
					backupVersion: 1,
					schemaVersion: 2,
					runtimeVersion: "0.1.0",
					createdAtMs: 100,
					excludesModelWeights: true,
					excludesSecrets: true,
					dbSha256: "abc",
				},
			};
		}
		if (name === "backup_restore") {
			if (input.passphrase === "wrong-passphrase-1") {
				throw new Error("Invalid input");
			}
			return {
				backupVersion: 1,
				schemaVersion: 2,
				runtimeVersion: "0.1.0",
				createdAtMs: 100,
				excludesModelWeights: true,
				excludesSecrets: true,
				dbSha256: "abc",
			};
		}
		throw new Error(`Unexpected command ${name}`);
	});

	await act(async () => root.render(<BackupPanel onRestored={onRestored} />));

	const nameInput = container.querySelector(
		"#backup-archive-name",
	) as HTMLInputElement;
	const exportPass = container.querySelector(
		"#backup-export-passphrase",
	) as HTMLInputElement;
	await act(async () => {
		setInput(nameInput, "nightly");
		setInput(exportPass, "correct-passphrase-123");
	});
	await act(async () => {
		nameInput.form?.requestSubmit();
	});
	expect(container.querySelector('[role="status"]')?.textContent).toContain(
		"nightly.qvbak",
	);

	const restorePass = container.querySelector(
		"#backup-restore-passphrase",
	) as HTMLInputElement;
	async function confirmRestore() {
		await act(async () => restorePass.form?.requestSubmit());
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			"Replace your current workspace with nightly.qvbak?",
		);
		const replace = container.querySelector<HTMLButtonElement>(
			'button[data-variant="destructive"]',
		);
		expect(replace?.textContent).toBe("Replace workspace");
		await act(async () => replace?.click());
	}
	await act(async () => {
		setInput(restorePass, "wrong-passphrase-1");
	});
	await act(async () => restorePass.form?.requestSubmit());
	const cancel = Array.from(container.querySelectorAll("button")).find(
		(button) => button.textContent === "Cancel",
	);
	expect(cancel).toBeDefined();
	await act(async () => cancel?.click());
	expect(native.mock.calls.some(([cmd]) => cmd === "backup_restore")).toBe(
		false,
	);
	await confirmRestore();
	expect(container.querySelector('[role="alert"]')?.textContent).toContain(
		"Invalid input",
	);
	expect(onRestored).not.toHaveBeenCalled();

	await act(async () => {
		setInput(restorePass, "correct-passphrase-123");
	});
	await confirmRestore();
	expect(container.querySelector('[role="status"]')?.textContent).toContain(
		"Restored workspace from nightly.qvbak",
	);
	expect(onRestored).toHaveBeenCalledTimes(1);
});

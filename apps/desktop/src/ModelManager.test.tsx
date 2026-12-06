// @vitest-environment jsdom
/**
 * [INPUT]: Explicit inventory, command and channel fixtures drive the rendered manager.
 * [OUTPUT]: Covers first launch, recovery, progress and verified text status notifications.
 * [POS]: Native model IPC interaction coverage for ModelManager.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProgress, ModelRow } from "./lib/ipc/models";
import { ModelManager } from "./ModelManager";

vi.mock("@tauri-apps/api/core", () => ({
	invoke: vi.fn(),
	Channel: class {},
}));

const textFixture: ModelRow = {
	role: "text",
	name: "fixture-text.gguf",
	bytes: 400,
	sha256: "a".repeat(64),
	license: "fixture-license",
	status: { kind: "missing" },
};
const projectorFixture: ModelRow = {
	...textFixture,
	role: "projector",
	name: "fixture-projector.gguf",
	status: { kind: "corrupt" },
};

const native = vi.mocked(invoke);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function button(label: string, role?: ModelRow["role"]) {
	const scope = role
		? container.querySelector(`[aria-labelledby="model-${role}"]`)
		: container;
	const found = Array.from(scope?.querySelectorAll("button") ?? []).find(
		(item) => item.textContent === label,
	);
	if (!found) throw new Error(`Missing ${label} control`);
	return found;
}

async function click(label: string, role?: ModelRow["role"]) {
	await act(async () => button(label, role).click());
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	root = createRoot(container);
	native.mockReset();
});

afterEach(async () => {
	await act(async () => root.unmount());
	vi.unstubAllGlobals();
});

it.each([
	["Download", "model_download"],
	["Import GGUF", "model_import"],
])(
	"finishes first launch via %s with no projector installed",
	async (label, command) => {
		const missingProjector: ModelRow = {
			...projectorFixture,
			status: { kind: "missing" },
		};
		const onTextStatus = vi.fn();
		native.mockResolvedValueOnce([textFixture, missingProjector]);
		await act(async () =>
			root.render(<ModelManager onTextStatus={onTextStatus} />),
		);
		expect(native.mock.calls.map(([name]) => name)).toEqual(["model_list"]);
		expect(onTextStatus).toHaveBeenLastCalledWith("missing");
		expect(container.textContent).toContain(
			"import the matching GGUF file offline",
		);
		expect(container.textContent).toContain("skip it for text chat");

		let finishInventory!: (rows: ModelRow[]) => void;
		native.mockResolvedValueOnce(undefined).mockReturnValueOnce(
			new Promise<ModelRow[]>((resolve) => {
				finishInventory = resolve;
			}),
		);
		await click(label, "text");
		expect(onTextStatus).not.toHaveBeenCalledWith("ready");
		await act(async () =>
			finishInventory([
				{ ...textFixture, status: { kind: "ready" } },
				missingProjector,
			]),
		);
		expect(native.mock.calls.map(([name]) => name)).toEqual([
			"model_list",
			command,
			"model_list",
		]);
		expect(onTextStatus).toHaveBeenLastCalledWith("ready");
		expect(container.textContent).toContain("Open a chat");
	},
);

it("offers a replacement after text verification fails", async () => {
	const corrupt: ModelRow = { ...textFixture, status: { kind: "corrupt" } };
	const onTextStatus = vi.fn();
	native.mockResolvedValueOnce([corrupt, projectorFixture]);
	await act(async () =>
		root.render(<ModelManager onTextStatus={onTextStatus} />),
	);
	expect(onTextStatus).toHaveBeenLastCalledWith("corrupt");
	expect(container.textContent).toContain("Replace the corrupt text model");
	native
		.mockRejectedValueOnce("DigestMismatch")
		.mockResolvedValueOnce([corrupt, projectorFixture]);
	await click("Import GGUF", "text");
	expect(container.textContent).toContain("SHA-256 verification failed");
	expect(button("Download", "text").disabled).toBe(false);
	expect(button("Import GGUF", "text").disabled).toBe(false);
	expect(onTextStatus).not.toHaveBeenCalledWith("ready");
});

it("cancels a download, reads its partial size and ignores its channel after resume", async () => {
	native.mockResolvedValueOnce([textFixture, projectorFixture]);
	await act(async () => root.render(<ModelManager />));
	let rejectDownload!: (reason: string) => void;
	native.mockReturnValueOnce(
		new Promise((_, reject) => {
			rejectDownload = reject;
		}),
	);
	await click("Download", "text");
	const args = native.mock.calls[1][1] as {
		id: string;
		progress: { onmessage(event: ModelProgress): void };
	};
	expect(native).toHaveBeenCalledWith("model_download", {
		id: "text",
		progress: args.progress,
	});
	const event: ModelProgress = {
		role: "text",
		phase: "downloading",
		completed: 100,
		total: 400,
	};
	await act(async () => args.progress.onmessage(event));
	expect(container.querySelector("progress")?.value).toBe(100);
	expect(button("Import GGUF", "projector").disabled).toBe(false);
	native.mockResolvedValueOnce(undefined);
	await click("Cancel", "text");
	expect(native).toHaveBeenCalledWith("model_cancel", { id: "text" });
	expect(container.textContent).toContain("Cancelling");
	native.mockResolvedValueOnce([
		{ ...textFixture, status: { kind: "partial", bytes: 100 } },
		projectorFixture,
	]);
	await act(async () => rejectDownload("Cancelled"));
	expect(container.textContent).toContain("Partial download · 100 B saved");
	expect(container.textContent).toContain(
		"Resume the download to use the bytes already saved",
	);
	expect(container.textContent).toContain("Cancelled.");
	let finish!: () => void;
	native.mockReturnValueOnce(
		new Promise<void>((resolve) => {
			finish = resolve;
		}),
	);
	await click("Resume download", "text");
	const newChannel = (native.mock.calls[4][1] as typeof args).progress;
	await act(async () => {
		newChannel.onmessage({ ...event, phase: "verifying", completed: 250 });
		args.progress.onmessage(event);
	});
	expect(container.querySelector("progress")?.value).toBe(250);
	expect(container.textContent).toContain("Verifying SHA-256");
	native.mockResolvedValueOnce([
		{ ...textFixture, status: { kind: "ready" } },
		projectorFixture,
	]);
	await act(async () => finish());
	expect(container.textContent).toContain("Verified");
	expect(
		native.mock.calls.filter(([name]) => name === "model_list"),
	).toHaveLength(3);
});

it("recovers from an inventory failure and reports an import mismatch before removal", async () => {
	const onTextStatus = vi.fn();
	native.mockRejectedValueOnce("Storage");
	await act(async () =>
		root.render(<ModelManager onTextStatus={onTextStatus} />),
	);
	expect(onTextStatus).toHaveBeenLastCalledWith("unavailable");
	expect(container.querySelector('[role="alert"]')?.textContent).toContain(
		"file permissions",
	);
	native.mockResolvedValueOnce([textFixture, projectorFixture]);
	await click("Refresh status");
	expect(onTextStatus).toHaveBeenLastCalledWith("missing");
	expect(container.textContent).toContain("Corrupt file");
	native
		.mockRejectedValueOnce("DigestMismatch")
		.mockResolvedValueOnce([textFixture, projectorFixture]);
	await click("Import GGUF", "projector");
	expect(native).toHaveBeenCalledWith("model_import", {
		id: "projector",
		progress: expect.anything(),
	});
	expect(container.textContent).toContain("SHA-256 verification failed");
	native
		.mockResolvedValueOnce(undefined)
		.mockResolvedValueOnce([
			textFixture,
			{ ...projectorFixture, status: { kind: "missing" } },
		]);
	await click("Remove", "projector");
	expect(native).toHaveBeenCalledWith("model_remove", { id: "projector" });
	expect(container.textContent).not.toContain("Corrupt file");
	expect(container.textContent).not.toContain("SHA-256 verification failed");
});

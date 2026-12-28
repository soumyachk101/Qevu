// @vitest-environment jsdom
/**
 * [INPUT]: Deferred native search fixtures complete across query and mode changes.
 * [OUTPUT]: Exercises selection, stale responses, empty results and safe errors.
 * [POS]: Covers the search control and its typed adapter at the IPC boundary.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConversationSearch } from "./ConversationSearch";
import type { Conversation } from "./lib/ipc/chat";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const native = vi.mocked(invoke);
const select = vi.fn();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let pending: ((rows: Conversation[]) => void)[];

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	select.mockReset();
	pending = [];
	native.mockReset().mockImplementation(
		() =>
			new Promise<Conversation[]>((resolve) => {
				pending.push(resolve);
			}),
	);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function render(temporary: boolean) {
	return act(async () => {
		root.render(<ConversationSearch temporary={temporary} onSelect={select} />);
	});
}

function input() {
	const field = container.querySelector("input");
	if (!field) throw new Error("Missing search input");
	return field;
}

async function type(query: string) {
	await act(async () => {
		const field = input();
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(field, query);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => {
		vi.runOnlyPendingTimers();
	});
}

it("selects the current match when an earlier query finishes last", async () => {
	await render(false);
	await type("older");
	await type(" newer ");
	expect(native).toHaveBeenLastCalledWith("chat_search", {
		temporary: false,
		query: "newer",
	});
	await act(async () => pending[1]([{ id: "current", title: "Current" }]));
	await act(async () => pending[0]([{ id: "stale", title: "Stale" }]));
	expect(container.textContent).not.toContain("Stale");
	container.querySelector<HTMLButtonElement>(".conversation-row")?.click();
	expect(select).toHaveBeenCalledWith("current", "Current");
});

it("drops the query, displayed rows and pending replies on a mode switch", async () => {
	await render(false);
	await type("saved");
	await act(async () => pending[0]([{ id: "saved", title: "Saved chat" }]));
	expect(container.textContent).toContain("Saved chat");
	await render(true);
	expect(input().value).toBe("");
	expect(container.querySelector("button")).toBeNull();
	expect(native).toHaveBeenCalledTimes(1);

	await type("private");
	expect(native).toHaveBeenLastCalledWith("chat_search", {
		temporary: true,
		query: "private",
	});
	await render(false);
	await act(async () => pending[1]([{ id: "private", title: "Private chat" }]));
	expect(input().value).toBe("");
	expect(container.textContent).not.toContain("Private chat");
	expect(container.querySelector("button")).toBeNull();
	expect(native).toHaveBeenCalledTimes(2);
});

it("shows empty results and hides native error details", async () => {
	await render(false);
	await type("absent");
	await act(async () => pending[0]([]));
	expect(container.textContent).toContain("No matching conversations.");
	native.mockRejectedValueOnce(new Error("Private fixture detail"));
	await type("failed");
	expect(container.querySelector('[role="alert"]')?.textContent).toBe(
		"Couldn’t search conversations.",
	);
});

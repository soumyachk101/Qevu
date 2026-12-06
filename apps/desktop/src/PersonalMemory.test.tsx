// @vitest-environment jsdom
/**
 * [INPUT]: React DOM renders PersonalMemory with an explicitly mocked Tauri IPC layer.
 * [OUTPUT]: Tests lazy open, opt-in toggle, add, provenance links, edit, delete, clear, disable and errors.
 * [POS]: Exercises the frontend personal memory panel and typed memory IPC adapter together.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PersonalMemory } from "./PersonalMemory";
import type { Message } from "./lib/ipc/chat";
import type { MemoryFact } from "./lib/ipc/memory";

vi.mock("@tauri-apps/api/core", () => ({
	invoke: vi.fn(),
}));

const native = vi.mocked(invoke);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let enabled: boolean;
let facts: MemoryFact[];
let nextId: number;

const sampleMessages: Message[] = [
	{
		ordinal: 1,
		role: "user",
		content: "I live in Austin and prefer Rust.",
		state: null,
	},
	{
		ordinal: 2,
		role: "assistant",
		content: "Understood.",
		state: "completed",
	},
];

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	enabled = false;
	facts = [];
	nextId = 1;
	native.mockReset();
	native.mockImplementation(async (name, args) => {
		const input = (args ?? {}) as Record<string, unknown>;
		switch (name) {
			case "memory_enabled":
				return enabled;
			case "memory_set_enabled":
				enabled = Boolean(input.enabled);
				return;
			case "memory_list":
				return { items: [...facts], next: null };
			case "memory_add": {
				const added: MemoryFact = {
					id: `fact-${nextId++}`,
					text: String(input.text),
					sourceConversationId: String(input.conversationId),
					sourceOrdinal: Number(input.sourceOrdinal),
					approvedAt: 1_700_000_000_000,
					updatedAt: 1_700_000_000_000,
				};
				facts.push(added);
				return added;
			}
			case "memory_edit": {
				const id = String(input.id);
				const found = facts.find((row) => row.id === id);
				if (!found) throw new Error("Not found");
				found.text = String(input.text);
				found.updatedAt = 1_700_000_005_000;
				return found;
			}
			case "memory_delete": {
				const id = String(input.id);
				facts = facts.filter((row) => row.id !== id);
				return;
			}
			case "memory_clear":
				facts = [];
				return;
			default:
				throw new Error(`Unexpected command ${name}`);
		}
	});
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

function button(label: string) {
	const found = Array.from(container.querySelectorAll("button")).find(
		(el) => el.textContent === label,
	);
	if (!found) throw new Error(`Missing button: ${label}`);
	return found;
}

async function openPanel() {
	const details = container.querySelector("details");
	const summary = details?.querySelector("summary");
	if (!details || !summary) throw new Error("Missing details summary");
	await act(async () => {
		details.open = true;
		details.dispatchEvent(new Event("toggle"));
	});
}

it("stays lazy until opened, supports opt-in, add, provenance, edit, delete, disable and clear", async () => {
	await act(async () =>
		root.render(
			<PersonalMemory conversationId="conv-1" messages={sampleMessages} />,
		),
	);
	expect(native).not.toHaveBeenCalled();

	await openPanel();
	expect(native).toHaveBeenCalledWith("memory_enabled");
	expect(native).toHaveBeenCalledWith("memory_list", {
		conversationId: "conv-1",
		after: null,
	});
	expect(container.textContent).toContain("Personal memory is off");

	const toggle = container.querySelector<HTMLInputElement>(
		'input[type="checkbox"]',
	);
	if (!toggle) throw new Error("Missing opt-in checkbox");
	expect(toggle.checked).toBe(false);

	// Opt in
	await act(async () => toggle.click());
	expect(native).toHaveBeenCalledWith("memory_set_enabled", { enabled: true });
	expect(toggle.checked).toBe(true);

	// Choose source message and save fact
	const select = container.querySelector("select");
	if (!select) throw new Error("Missing source select");
	await act(async () => {
		select.value = "1";
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
	const textarea = container.querySelector("textarea");
	if (!textarea) throw new Error("Missing review textarea");
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)?.set?.call(textarea, "User lives in Austin");
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => button("Save fact").click());

	expect(native).toHaveBeenCalledWith("memory_add", {
		conversationId: "conv-1",
		sourceOrdinal: 1,
		text: "User lives in Austin",
	});
	const link = container.querySelector<HTMLAnchorElement>(
		'a[href="#message-1"]',
	);
	expect(link?.textContent).toBe("Source · message 1");
	expect(container.textContent).toContain("User lives in Austin");

	// Edit the saved fact
	await act(async () => button("Edit").click());
	const editField = container.querySelector("textarea");
	if (!editField) throw new Error("Missing edit textarea");
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)?.set?.call(editField, "User lives in Austin, TX");
		editField.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => button("Save fact").click());
	expect(native).toHaveBeenCalledWith("memory_edit", {
		conversationId: "conv-1",
		id: "fact-1",
		text: "User lives in Austin, TX",
	});
	expect(container.textContent).toContain("User lives in Austin, TX");

	// Disable memory — saved facts remain inspectable and clearable/deletable
	await act(async () => toggle.click());
	expect(native).toHaveBeenCalledWith("memory_set_enabled", {
		enabled: false,
	});
	expect(container.textContent).toContain("User lives in Austin, TX");
	expect(container.querySelector("select")).toBeNull();
	expect(
		Array.from(container.querySelectorAll("button")).some(
			(el) => el.textContent === "Edit",
		),
	).toBe(false);

	// Clear all facts with confirmation
	await act(async () => button("Clear all facts").click());
	await act(async () => button("Cancel clear").click());
	expect(container.textContent).toContain("User lives in Austin, TX");
	await act(async () => button("Clear all facts").click());
	await act(async () => button("Confirm clear all").click());
	expect(native).toHaveBeenCalledWith("memory_clear", {
		conversationId: "conv-1",
	});
	expect(container.textContent).toContain("All saved facts cleared.");
	expect(container.textContent).not.toContain("User lives in Austin, TX");

	// Re-enable, add two facts, and delete one individually
	await act(async () => toggle.click());
	facts.push({
		id: "fact-keep",
		text: "User prefers Rust",
		sourceConversationId: "other-conv",
		sourceOrdinal: 3,
		approvedAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
	});
	await act(async () => toggle.click()); // disable refreshes list
	await act(async () => toggle.click()); // enable refreshes list
	expect(container.textContent).toContain(
		"Source · conversation other-conv, message 3",
	);
	await act(async () => button("Delete").click());
	expect(native).toHaveBeenCalledWith("memory_delete", {
		conversationId: "conv-1",
		id: "fact-keep",
	});
	expect(container.textContent).toContain("Fact deleted.");
	expect(container.textContent).not.toContain("User prefers Rust");
});

it("recovers cleanly when reading initial memory consent fails", async () => {
	native.mockRejectedValueOnce(new Error("IPC error"));
	await act(async () =>
		root.render(
			<PersonalMemory conversationId="conv-1" messages={sampleMessages} />,
		),
	);
	await openPanel();
	expect(container.querySelector('[role="alert"]')?.textContent).toContain(
		"Couldn’t read the memory setting.",
	);
	await act(async () => button("Retry memory setting").click());
	expect(
		container.querySelector<HTMLInputElement>('input[type="checkbox"]')
			?.disabled,
	).toBe(false);
});

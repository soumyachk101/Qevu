// @vitest-environment jsdom
/**
 * [INPUT]: Native command fixtures drive Chat through real DOM controls and per-send channels.
 * [OUTPUT]: Covers partial stops, channel isolation, history recovery failed input retry, and a composer-first empty workspace.
 * [POS]: Exercises the renderer and typed chat adapter together at the native boundary.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Chat } from "./Chat";
import type { ChatEvent, Message } from "./lib/ipc/chat";

vi.mock("@tauri-apps/api/core", () => ({
	invoke: vi.fn(),
	Channel: class {},
}));

const native = vi.mocked(invoke);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let history: Message[];
let failure: string | null;
let sends: {
	events: { onmessage(event: ChatEvent): void };
	finish: () => void;
}[];

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	history = [];
	failure = null;
	sends = [];
	native.mockReset();
	native.mockImplementation(async (name, args) => {
		const input = args as Record<string, unknown>;
		switch (name) {
			case "chat_list":
				return input.temporary ? [] : [{ id: "saved", title: "Fixture chat" }];
			case "chat_search":
				return [{ id: "archived", title: "Older conversation" }];
			case "chat_new":
				return "private";
			case "chat_history":
				return input.temporary
					? []
					: history
							.filter((row) => row.ordinal > Number(input.afterOrdinal))
							.slice(0, 64);
			case "chat_send":
				if (failure) throw failure;
				return new Promise<void>((finish) => {
					sends.push({
						events: input.events as (typeof sends)[number]["events"],
						finish,
					});
				});
			case "chat_stop":
				return;
			default:
				throw new Error("Unexpected fixture command");
		}
	});
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

function control(label: string) {
	const found = Array.from(container.querySelectorAll("button")).find(
		(button) => button.textContent === label,
	);
	if (!found) throw new Error(`Missing ${label}`);
	return found;
}

function composer() {
	const field = container.querySelector("textarea");
	if (!field) throw new Error("Missing composer");
	return field;
}

async function type(text: string) {
	const field = composer();
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)?.set?.call(field, text);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

async function key(key: string) {
	await act(async () => {
		composer().dispatchEvent(
			new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
		);
	});
}

it("streams ordered deltas and restores the stored partial reply after Escape", async () => {
	await act(async () => root.render(<Chat />));
	await type("Hello");
	await key("Enter");
	const { events, finish } = sends[0];
	await act(async () => {
		events.onmessage({ runId: "r", sequence: 0, kind: "started" });
		events.onmessage({
			runId: "r",
			sequence: 1,
			kind: "budget",
			contextTokens: 100,
			promptTokens: 40,
			outputReserve: 50,
			safetyMargin: 10,
			omittedTurns: 2,
		});
		events.onmessage({
			runId: "r",
			sequence: 2,
			kind: "delta",
			text: "First words",
		});
		events.onmessage({
			runId: "r",
			sequence: 1,
			kind: "delta",
			text: "late delta",
		});
		events.onmessage({
			runId: "other",
			sequence: 90,
			kind: "delta",
			text: "foreign delta",
		});
	});
	expect(container.textContent).toContain("First words");
	expect(container.textContent).not.toMatch(/late delta|foreign delta/);
	expect(container.textContent).toContain("40 prompt tokens");
	expect(container.textContent).toContain("omitted from this prompt: 2");
	await key("Escape");
	expect(native).toHaveBeenCalledWith("chat_stop", { runId: "r" });
	history = [
		{ ordinal: 1, role: "user", content: "Hello", state: null },
		{
			ordinal: 2,
			role: "assistant",
			content: "First words saved",
			state: "cancelled",
		},
	];
	await act(async () => {
		events.onmessage({
			runId: "r",
			sequence: 3,
			kind: "terminal",
			outcome: "cancelled",
		});
		finish();
	});
	expect(container.textContent).toContain("First words saved");
	expect(container.textContent).toContain("Response stopped.");
});

it("isolates temporary conversations from an in-flight saved conversation", async () => {
	await act(async () => root.render(<Chat />));
	await type("Saved input");
	await key("Enter");
	const old = sends[0];
	await act(async () =>
		container
			.querySelector<HTMLInputElement>('input[type="checkbox"]')
			?.click(),
	);
	await act(async () => control("New chat").click());
	expect(native).toHaveBeenCalledWith("chat_history", {
		temporary: true,
		conversationId: "private",
		afterOrdinal: 0,
	});
	await type("Private input");
	await key("Enter");
	expect(sends[1].events).not.toBe(old.events);
	await act(async () => {
		old.events.onmessage({ runId: "old", sequence: 1, kind: "started" });
		old.events.onmessage({
			runId: "old",
			sequence: 2,
			kind: "delta",
			text: "Retired reply",
		});
		old.events.onmessage({
			runId: "old",
			sequence: 3,
			kind: "terminal",
			outcome: "failed",
		});
		old.finish();
		sends[1].events.onmessage({ runId: "new", sequence: 1, kind: "started" });
		sends[1].events.onmessage({
			runId: "new",
			sequence: 2,
			kind: "delta",
			text: "Private reply",
		});
	});
	expect(native).toHaveBeenCalledWith("chat_stop", { runId: "old" });
	expect(container.textContent).toContain("Private reply");
	expect(container.textContent).not.toMatch(
		/Saved input|Retired reply|Fixture chat/,
	);
});

it("loads remaining history, explains overflow and retries the preserved input", async () => {
	history = Array.from({ length: 65 }, (_, index) => ({
		ordinal: index + 1,
		role: "user",
		content: `History row ${index + 1}`,
		state: null,
	}));
	await act(async () => root.render(<Chat />));
	expect(native).toHaveBeenCalledWith("chat_history", {
		temporary: false,
		conversationId: "saved",
		afterOrdinal: 64,
	});
	expect(container.textContent).toContain("History row 65");
	failure = "ContextOverflow";
	await type("Failed input");
	await key("Enter");
	expect(composer().value).toBe("Failed input");
	expect(container.textContent).toContain("exceeds the available context");
	failure = null;
	await act(async () => control("Retry message").click());
	expect(native).toHaveBeenLastCalledWith("chat_send", {
		temporary: false,
		conversationId: "saved",
		text: "Failed input",
		events: sends[0].events,
	});
});

it("can retry an interrupted turn recovered from storage after reopening", async () => {
	history = [
		{ ordinal: 1, role: "user", content: "Recovered question", state: null },
		{
			ordinal: 2,
			role: "assistant",
			content: "Partial answer",
			state: "interrupted",
		},
	];
	await act(async () => root.render(<Chat />));
	expect(container.textContent).toContain("interrupted");
	expect(container.textContent).toContain("Partial answer");
	await act(async () => control("Retry message").click());
	expect(native).toHaveBeenLastCalledWith("chat_send", {
		temporary: false,
		conversationId: "saved",
		text: "Recovered question",
		events: sends[0].events,
	});
});

it("opens a search match outside the recent list and retains it after a send", async () => {
	await act(async () => root.render(<Chat />));
	const field = container.querySelector<HTMLInputElement>(
		"#conversation-search",
	);
	if (!field) throw new Error("Missing search field");
	await act(async () => {
		window.dispatchEvent(
			new KeyboardEvent("keydown", { key: "k", ctrlKey: true }),
		);
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(field, "archived");
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
	expect(document.activeElement).toBe(field);
	await act(async () => {
		await vi.waitFor(() =>
			expect(native).toHaveBeenCalledWith("chat_search", {
				temporary: false,
				query: "archived",
			}),
		);
	});
	await act(async () => control("Older conversation").click());
	expect(container.querySelector(".conversation h3")?.textContent).toBe(
		"Older conversation",
	);
	await type("Hello");
	await key("Enter");
	const { events, finish } = sends[0];
	await act(async () => {
		events.onmessage({ kind: "started", runId: "older-run", sequence: 1 });
		events.onmessage({
			kind: "terminal",
			outcome: "completed",
			runId: "older-run",
			sequence: 2,
		});
		finish();
	});
	expect(container.querySelector(".conversation h3")?.textContent).toBe(
		"Older conversation",
	);
});

it("collapses and reopens the sidebar, exposes accessible landmarks, and handles Cmd/Ctrl+N and Shift+Enter", async () => {
	await act(async () => root.render(<Chat />));
	const sidebar = container.querySelector("#chat-sidebar-panel");
	expect(sidebar?.getAttribute("aria-label")).toBe("Conversation history");
	expect(
		container.querySelector(".transcript")?.getAttribute("aria-label"),
	).toBe("Messages");
	expect(composer().getAttribute("aria-describedby")).toBe("chat-shortcuts");
	const activeItem = container.querySelector('[aria-current="true"]');
	expect(activeItem?.textContent).toBe("Fixture chat");

	const toggle = control("Hide sidebar");
	expect(toggle.getAttribute("aria-expanded")).toBe("true");
	await act(async () => toggle.click());
	expect(container.querySelector("#chat-sidebar-panel")).toBeNull();
	expect(control("Show sidebar").getAttribute("aria-expanded")).toBe("false");

	await act(async () => {
		window.dispatchEvent(
			new KeyboardEvent("keydown", { key: "n", ctrlKey: true }),
		);
	});
	expect(native).toHaveBeenCalledWith("chat_new", { temporary: false });

	await type("Line one");
	await act(async () => {
		composer().dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "Enter",
				shiftKey: true,
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	expect(sends).toHaveLength(0);

	await act(async () => {
		window.dispatchEvent(
			new KeyboardEvent("keydown", { key: "k", ctrlKey: true }),
		);
	});
	expect(container.querySelector("#chat-sidebar-panel")).not.toBeNull();
});

it("keeps the draft available when native memory pressure blocks model loading", async () => {
	await act(async () => root.render(<Chat />));
	failure = "MemoryPressure";
	await type("Keep this draft");
	await key("Enter");
	expect(composer().value).toBe("Keep this draft");
	expect(container.textContent).toContain("Free some memory and try again.");
});

it("sends selected projectId and opens verified citation links", async () => {
	const opened: string[] = [];
	await act(async () =>
		root.render(
			<Chat
				selectedProjectId="proj-1"
				selectedProjectName="CoreDocs"
				onOpenCitation={(cite) => opened.push(cite.citationId)}
			/>,
		),
	);
	expect(container.textContent).toContain("Grounded in project: CoreDocs");
	await type("Where is WAL configured?");
	await key("Enter");
	expect(native).toHaveBeenCalledWith("chat_send", {
		temporary: false,
		conversationId: "saved",
		text: "Where is WAL configured?",
		events: sends[0].events,
		projectId: "proj-1",
	});
	const { events, finish } = sends[0];
	const citation = {
		citationId: "S1",
		projectId: "proj-1",
		documentId: "doc-1",
		chunkId: "chunk-1",
		displayName: "storage.md",
		page: 2,
		lineStart: 10,
		lineEnd: 24,
		snippet: "WAL mode enabled",
	};
	history = [
		{
			ordinal: 1,
			role: "user",
			content: "Where is WAL configured?",
			state: null,
		},
		{
			ordinal: 2,
			role: "assistant",
			content: "WAL mode is enabled [S1].",
			state: "completed",
			citations: [citation],
		},
	];
	await act(async () => {
		events.onmessage({ kind: "started", runId: "rag-run", sequence: 1 });
		events.onmessage({
			kind: "delta",
			runId: "rag-run",
			sequence: 2,
			text: "WAL mode is enabled [S1].",
		});
		events.onmessage({
			kind: "citations",
			runId: "rag-run",
			sequence: 3,
			citations: [citation],
			invalidCitationIds: [],
			abstained: false,
		});
		events.onmessage({
			kind: "terminal",
			runId: "rag-run",
			sequence: 4,
			outcome: "completed",
		});
		finish();
	});
	const link = control("[S1] storage.md (p. 2, lines 10–24)");
	await act(async () => link.click());
	expect(opened).toEqual(["S1"]);
});

it("creates branches, exports with plaintext warning, and deletes child branches", async () => {
	const branchList: import("./lib/ipc/backup").Branch[] = [
		{
			id: "saved",
			conversationId: "saved",
			ancestorMessageId: null,
			ancestorOrdinal: null,
			isRoot: true,
			ownMessages: 2,
			createdAt: 1,
			preview: "Root",
		},
	];
	history = [
		{ id: "m1", ordinal: 1, role: "user", content: "Root prompt", state: null },
		{
			id: "m2",
			ordinal: 2,
			role: "assistant",
			content: "Root answer",
			state: "completed",
		},
	];
	native.mockImplementation(async (name, args) => {
		const input = (args ?? {}) as Record<string, unknown>;
		switch (name) {
			case "chat_list":
				return input.temporary ? [] : [{ id: "saved", title: "Fixture chat" }];
			case "chat_history":
				return input.branchId === "b1"
					? [
							...history,
							{
								id: "m3",
								ordinal: 3,
								role: "user",
								content: "Alt prompt",
								state: null,
							},
						].filter((r) => r.ordinal > Number(input.afterOrdinal))
					: history.filter((r) => r.ordinal > Number(input.afterOrdinal));
			case "branch_list":
				return branchList;
			case "branch_create":
				branchList.push({
					id: "b1",
					conversationId: "saved",
					ancestorMessageId: "m2",
					ancestorOrdinal: 2,
					isRoot: false,
					ownMessages: 1,
					createdAt: 2,
					preview: "Alt",
				});
				return "b1";
			case "branch_export":
				return {
					warning: "Plaintext export warning: unencrypted file.",
					format: input.format,
					content: "# Exported\nRoot answer",
				};
			case "branch_delete":
				branchList.splice(1, 1);
				return;
			default:
				throw new Error(`Unexpected fixture command ${name}`);
		}
	});

	await act(async () => root.render(<Chat />));
	const branchButtons = Array.from(container.querySelectorAll("button")).filter(
		(btn) => btn.textContent === "Branch from message",
	);
	await act(async () => branchButtons[1]?.click());
	expect(container.textContent).toContain("Alt prompt");

	await act(async () => control("Export Markdown").click());
	expect(container.querySelector('[role="alert"]')?.textContent).toContain(
		"Plaintext export warning",
	);
	expect(
		(
			container.querySelector(
				'textarea[aria-label="Plaintext export content"]',
			) as HTMLTextAreaElement
		).value,
	).toContain("# Exported");

	await act(async () => control("Delete branch").click());
	expect(container.textContent).not.toContain("Alt prompt");
	expect(container.textContent).toContain("Root answer");
});

it("applies starter prompts to the composer, renders checkpoint jumps, and copies replies", async () => {
	history = [
		{ id: "m1", ordinal: 1, role: "user", content: "One", state: null },
		{
			id: "m2",
			ordinal: 2,
			role: "assistant",
			content: "Copyable answer",
			state: "completed",
		},
		{ id: "m3", ordinal: 3, role: "user", content: "Three", state: null },
		{
			id: "m4",
			ordinal: 4,
			role: "assistant",
			content: "Four",
			state: "completed",
		},
	];
	let starterMode = true;
	native.mockImplementation(async (name, args) => {
		const input = (args ?? {}) as Record<string, unknown>;
		switch (name) {
			case "chat_list":
				return input.temporary ? [] : [{ id: "saved", title: "Fixture chat" }];
			case "chat_history":
				return starterMode
					? []
					: history.filter((r) => r.ordinal > Number(input.afterOrdinal));
			case "branch_list":
				return [];
			default:
				throw new Error(`Unexpected fixture command ${name}`);
		}
	});

	const writeText = vi.fn().mockResolvedValue(undefined);
	const originalClipboard = Object.getOwnPropertyDescriptor(
		navigator,
		"clipboard",
	);
	Object.defineProperty(navigator, "clipboard", {
		configurable: true,
		value: { writeText },
	});
	try {
		await act(async () => root.render(<Chat />));
		const starter = container.querySelector(
			".starter-prompt-btn",
		) as HTMLButtonElement | null;
		expect(starter).not.toBeNull();
		await act(async () => starter?.click());
		const composer = container.querySelector(
			"#chat-message",
		) as HTMLTextAreaElement | null;
		expect(composer?.value).toBe(starter?.textContent ?? "");

		starterMode = false;
		await act(async () => root.render(<Chat key="loaded" />));
		const timelineDots = container.querySelectorAll(
			".timeline-rail .timeline-dot-btn",
		);
		expect(timelineDots).toHaveLength(2);
		expect(timelineDots[0]?.textContent).toBe("");
		expect(timelineDots[0]?.getAttribute("aria-label")).toBe(
			"Jump to prompt 1: One",
		);
		expect(timelineDots[1]?.getAttribute("aria-current")).toBe("step");

		await act(async () => {
			(timelineDots[0] as HTMLButtonElement).focus();
		});
		expect(container.querySelector(".timeline-tooltip")?.textContent).toBe(
			"One",
		);

		const firstTurn = container.querySelector("#message-1") as HTMLElement;
		const scrollIntoView = vi.fn();
		firstTurn.scrollIntoView = scrollIntoView;
		await act(async () => (timelineDots[0] as HTMLButtonElement).click());
		expect(timelineDots[0]?.getAttribute("aria-current")).toBe("step");
		expect(scrollIntoView).toHaveBeenCalledWith({
			behavior: "smooth",
			block: "start",
		});

		const copyBtn = control("Copy reply");
		await act(async () => copyBtn.click());
		expect(writeText).toHaveBeenCalledWith("Copyable answer");
		expect(copyBtn.textContent).toBe("Copied");
	} finally {
		if (originalClipboard) {
			Object.defineProperty(navigator, "clipboard", originalClipboard);
		} else {
			delete (navigator as unknown as Record<string, unknown>).clipboard;
		}
	}
});

it("starts live voice dictation inline without redirecting and inserts transcript on Done", async () => {
	const onOpenSettings = vi.fn();
	native.mockImplementation(async (name, args) => {
		const input = (args ?? {}) as Record<string, unknown>;
		switch (name) {
			case "chat_list":
				return input.temporary ? [] : [{ id: "saved", title: "Fixture chat" }];
			case "chat_history":
				return [];
			case "branch_list":
				return [];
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
			case "voice_live_status":
				return {
					recording: true,
					level: 64,
					partialTranscript: "Hello from my mic",
					error: null,
				};
			case "voice_stop_recording":
				return "Hello from my mic.";
			default:
				throw new Error(`Unexpected fixture command ${name}`);
		}
	});

	await act(async () => root.render(<Chat onOpenSettings={onOpenSettings} />));
	const micButton = container.querySelector(
		".voice-mode-btn",
	) as HTMLButtonElement | null;
	expect(micButton).not.toBeNull();
	await act(async () => micButton?.click());
	expect(onOpenSettings).not.toHaveBeenCalled();
	expect(container.querySelector(".voice-live-bar")).not.toBeNull();

	const doneButton = container.querySelector(
		".voice-done-btn",
	) as HTMLButtonElement | null;
	expect(doneButton?.textContent).toBe("Done");
	await act(async () => doneButton?.click());

	const composer = container.querySelector(
		"#chat-message",
	) as HTMLTextAreaElement | null;
	expect(composer?.value).toBe("Hello from my mic.");
	expect(onOpenSettings).not.toHaveBeenCalled();
});

it("shows inline voice notice instead of redirecting when dictation is unavailable", async () => {
	const onOpenSettings = vi.fn();
	native.mockImplementation(async (name, args) => {
		const input = (args ?? {}) as Record<string, unknown>;
		switch (name) {
			case "chat_list":
				return input.temporary ? [] : [{ id: "saved", title: "Fixture chat" }];
			case "chat_history":
				return [];
			case "branch_list":
				return [];
			case "voice_capabilities":
				return {
					sttAvailable: false,
					ttsAvailable: false,
					cloudFallbackBlocked: true,
					alwaysListening: false,
					recording: false,
					reason: "Enable on-device dictation in System Settings.",
				};
			default:
				throw new Error(`Unexpected fixture command ${name}`);
		}
	});

	await act(async () => root.render(<Chat onOpenSettings={onOpenSettings} />));
	const micButton = container.querySelector(
		".voice-mode-btn",
	) as HTMLButtonElement | null;
	await act(async () => micButton?.click());

	expect(onOpenSettings).not.toHaveBeenCalled();
	const errorBar = container.querySelector(".voice-error-bar");
	expect(errorBar?.textContent).toContain(
		"Enable on-device dictation in System Settings.",
	);
	await act(async () => control("Voice settings").click());
	expect(onOpenSettings).toHaveBeenCalledWith("voice");
});

it("shows a real composer before first use and sends the draft once through the correct privacy mode", async () => {
	await act(async () => root.render(<Chat />));
	expect(container.querySelector(".workspace-intro h3")?.textContent).toBe(
		"What’s on your mind?",
	);
	const toggle = container.querySelector<HTMLInputElement>(
		'.chat-heading input[type="checkbox"]',
	);
	if (!toggle) throw new Error("Missing temporary mode toggle");
	await act(async () => toggle.click());
	expect(container.querySelector(".workspace-intro h3")?.textContent).toBe(
		"Temporary chat",
	);
	expect(container.querySelector(".workspace-intro p")?.textContent).toContain(
		"aren’t saved to your history",
	);
	expect(composer().value).toBe("");
	expect(native).not.toHaveBeenCalledWith("chat_new", expect.anything());
	await type("Keep this temporary");
	expect(native).not.toHaveBeenCalledWith("chat_new", expect.anything());
	await key("Enter");
	expect(native).toHaveBeenCalledWith("chat_new", { temporary: true });
	expect(native).toHaveBeenCalledWith(
		"chat_send",
		expect.objectContaining({
			temporary: true,
			conversationId: "private",
			text: "Keep this temporary",
		}),
	);
	expect(sends).toHaveLength(1);
});

it("retains a first draft if chat creation fails, and opens model setup without creating history", async () => {
	const base = native.getMockImplementation();
	if (!base) throw new Error("Missing adapter");
	native.mockImplementation(async (name, args) => {
		if (name === "chat_list") return [];
		if (name === "chat_new") throw new Error("storage");
		return base(name, args);
	});
	const open = vi.fn();
	await act(async () =>
		root.render(<Chat needsModelSetup onOpenSettings={open} />),
	);
	await act(async () =>
		container.querySelector<HTMLButtonElement>(".model-setup-link")?.click(),
	);
	expect(open).toHaveBeenCalledWith("models");
	expect(native).not.toHaveBeenCalledWith("chat_new", expect.anything());
	await type("Don't lose my question");
	await key("Enter");
	expect(container.querySelector('[role="alert"]')?.textContent).toContain(
		"Couldn't create",
	);
	expect(composer().value).toBe("Don't lose my question");
	expect(sends).toHaveLength(0);
});

it("shows list errors when history is collapsed and ignores chat shortcuts while Settings is active", async () => {
	const base = native.getMockImplementation();
	if (!base) throw new Error("Missing adapter");
	native.mockImplementation(async (name, args) =>
		name === "chat_list"
			? Promise.reject(new Error("storage"))
			: base(name, args),
	);
	await act(async () => root.render(<Chat active={false} />));
	await act(async () =>
		window.dispatchEvent(
			new KeyboardEvent("keydown", { key: "n", ctrlKey: true }),
		),
	);
	expect(native).not.toHaveBeenCalledWith("chat_new", expect.anything());
	await act(async () => control("Hide sidebar").click());
	expect(
		container.querySelector(".chat-main [role=alert]")?.textContent,
	).toContain("Couldn't list conversations.");
	expect(control("Reload list")).toBeDefined();
});

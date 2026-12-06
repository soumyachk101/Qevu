/**
 * [INPUT]: Tauri invokes scoped chat commands and delivers native run events.
 * [OUTPUT]: Conversation creation, listing, history pages, streaming sends and stop.
 * [POS]: Chat's only transport. Each send owns a separate native channel.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Channel, invoke } from "@tauri-apps/api/core";

export interface Conversation {
	id: string;
	title: string;
}

type Outcome = "completed" | "cancelled" | "failed";

export interface Message {
	ordinal: number;
	role: "user" | "assistant";
	content: string;
	state: Outcome | "running" | "interrupted" | null;
}

export interface Budget {
	contextTokens: number;
	promptTokens: number;
	outputReserve: number;
	safetyMargin: number;
	omittedTurns: number;
}

export type ChatEvent = { runId: string; sequence: number } & (
	| { kind: "started" }
	| ({ kind: "budget" } & Budget)
	| { kind: "delta"; text: string }
	| { kind: "terminal"; outcome: Outcome; error?: string }
);

export function newChat(temporary: boolean) {
	return invoke<string>("chat_new", { temporary });
}

export function listChats(temporary: boolean) {
	return invoke<Conversation[]>("chat_list", { temporary });
}

export function historyPage(
	temporary: boolean,
	conversationId: string,
	afterOrdinal: number,
) {
	return invoke<Message[]>("chat_history", {
		temporary,
		conversationId,
		afterOrdinal,
	});
}

export function sendChat(
	temporary: boolean,
	conversationId: string,
	text: string,
	onEvent: (event: ChatEvent) => void,
) {
	const events = new Channel<ChatEvent>();
	events.onmessage = onEvent;
	return invoke<void>("chat_send", { temporary, conversationId, text, events });
}

export function stopChat(runId: string) {
	return invoke<void>("chat_stop", { runId });
}

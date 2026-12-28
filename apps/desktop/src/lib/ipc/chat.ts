/**
 * [INPUT]: Tauri invokes scoped chat commands and delivers native run events.
 * [OUTPUT]: Conversation creation, activity timestamps, history pages, streaming sends and stop.
 * [POS]: Chat's only transport. Each send owns a separate native channel.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Channel, invoke } from "@tauri-apps/api/core";

export interface Conversation {
	id: string;
	title: string;
	updatedAt?: number;
}

type Outcome = "completed" | "cancelled" | "failed";

export interface VerifiedCitation {
	citationId: string;
	projectId: string;
	documentId: string;
	chunkId: string;
	displayName: string;
	page?: number | null;
	lineStart: number;
	lineEnd: number;
	snippet: string;
}

export interface Message {
	id?: string;
	ordinal: number;
	role: "user" | "assistant";
	content: string;
	state: Outcome | "running" | "interrupted" | null;
	citations?: VerifiedCitation[];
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
	| {
			kind: "citations";
			citations: VerifiedCitation[];
			invalidCitationIds: string[];
			abstained: boolean;
	  }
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
	branchId?: string,
) {
	return invoke<Message[]>("chat_history", {
		temporary,
		conversationId,
		afterOrdinal,
		...(branchId ? { branchId } : {}),
	});
}

export function sendChat(
	temporary: boolean,
	conversationId: string,
	text: string,
	onEvent: (event: ChatEvent) => void,
	projectId?: string | null,
	branchId?: string,
	imageIds?: string[],
) {
	const events = new Channel<ChatEvent>();
	events.onmessage = onEvent;
	const payload: Record<string, unknown> = {
		temporary,
		conversationId,
		text,
		events,
	};
	if (projectId) payload.projectId = projectId;
	if (branchId) payload.branchId = branchId;
	if (imageIds?.length) payload.imageIds = imageIds;
	return invoke<void>("chat_send", payload);
}

export function stopChat(runId: string) {
	return invoke<void>("chat_stop", { runId });
}

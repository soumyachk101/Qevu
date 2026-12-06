/**
 * [INPUT]: Tauri invokes the native personal memory commands.
 * [OUTPUT]: Reads consent and pages of facts, changes consent and mutates/clears scoped facts.
 * [POS]: PersonalMemory uses this adapter for durable conversations.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";

export interface MemoryFact {
	id: string;
	text: string;
	sourceConversationId: string;
	sourceOrdinal: number;
	approvedAt: number;
	updatedAt: number;
}

export interface MemoryPage {
	items: MemoryFact[];
	next: string | number | null;
}

export function memoryEnabled() {
	return invoke<boolean>("memory_enabled");
}

export function setMemoryEnabled(enabled: boolean) {
	return invoke<void>("memory_set_enabled", { enabled });
}

export function listMemory(conversationId: string, after: MemoryPage["next"]) {
	return invoke<MemoryPage>("memory_list", { conversationId, after });
}

export function addMemory(
	conversationId: string,
	sourceOrdinal: number,
	text: string,
) {
	return invoke<MemoryFact>("memory_add", {
		conversationId,
		sourceOrdinal,
		text,
	});
}

export function editMemory(conversationId: string, id: string, text: string) {
	return invoke<MemoryFact>("memory_edit", { conversationId, id, text });
}

export function deleteMemory(conversationId: string, id: string) {
	return invoke<void>("memory_delete", { conversationId, id });
}

export function clearMemory(conversationId?: string) {
	return invoke<void>("memory_clear", {
		conversationId: conversationId ?? null,
	});
}

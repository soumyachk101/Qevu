/**
 * [INPUT]: The renderer supplies the privacy mode and search phrase.
 * [OUTPUT]: searchConversations returns matching conversation IDs and titles.
 * [POS]: Binds the search control to the native chat_search command.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import type { Conversation } from "./chat";

export function searchConversations(temporary: boolean, query: string) {
	return invoke<Conversation[]>("chat_search", { temporary, query });
}

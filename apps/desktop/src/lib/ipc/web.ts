/**
 * [INPUT]: Tauri invokes user-consented native web search and SSRF-guarded URL fetch commands.
 * [OUTPUT]: Typed remote citation and sanitized untrusted document wrappers with timestamps.
 * [POS]: Network access occurs in Rust only after an explicit native confirmation dialog.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";

export interface WebDocument {
	url: string;
	retrievedAtMs: number;
	retrievedAtIso: string;
	title: string;
	excerpt: string;
	untrustedNotice: string;
}

export interface SearchCitation {
	title: string;
	url: string;
	snippet: string;
	retrievedAtIso: string;
}

export function fetchWebDocument(url: string) {
	return invoke<WebDocument>("web_fetch_url", { url });
}

export function searchWebCitations(query: string, providerUrl?: string) {
	return invoke<SearchCitation[]>("web_search", {
		query,
		...(providerUrl?.trim() ? { providerUrl: providerUrl.trim() } : {}),
	});
}

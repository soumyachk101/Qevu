/**
 * [INPUT]: Optional user-submitted URLs and search queries, plus configurable provider URL.
 * [OUTPUT]: Separate consented search and URL workflows with busy, empty, citation, and excerpt states.
 * [POS]: Never triggers network traffic automatically; treats all retrieved content as untrusted data.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { SettingsNotice } from "./SettingsNotice";
import { useState } from "react";
import {
	fetchWebDocument,
	type SearchCitation,
	searchWebCitations,
	type WebDocument,
} from "./lib/ipc/web";

function normalizeWebError(err: unknown) {
	const msg =
		err instanceof Error
			? err.message
			: typeof err === "string"
				? err
				: "Web retrieval unavailable.";
	if (/offline|unreachable/i.test(msg)) {
		return "Offline or destination unreachable.";
	}
	return msg;
}

export function WebPanel() {
	const [query, setQuery] = useState("");
	const [providerUrl, setProviderUrl] = useState("");
	const [fetchUrl, setFetchUrl] = useState("");
	const [operation, setOperation] = useState<"search" | "fetch" | null>(null);
	const busy = operation !== null;
	const [searched, setSearched] = useState(false);
	const [citations, setCitations] = useState<SearchCitation[]>([]);
	const [document, setDocument] = useState<WebDocument | null>(null);
	const [error, setError] = useState<{
		action: "search" | "fetch";
		text: string;
	} | null>(null);

	async function handleSearch(event: React.FormEvent) {
		event.preventDefault();
		if (busy || !query.trim()) return;
		setOperation("search");
		setSearched(false);
		setCitations([]);
		setError(null);
		try {
			const rows = await searchWebCitations(query, providerUrl);
			setCitations(rows);
			setSearched(true);
		} catch (err) {
			setError({ action: "search", text: normalizeWebError(err) });
		} finally {
			setOperation(null);
		}
	}

	async function handleFetch(event: React.FormEvent) {
		event.preventDefault();
		if (busy || !fetchUrl.trim()) return;
		setOperation("fetch");
		setDocument(null);
		setError(null);
		try {
			const doc = await fetchWebDocument(fetchUrl);
			setDocument(doc);
		} catch (err) {
			setError({ action: "fetch", text: normalizeWebError(err) });
		} finally {
			setOperation(null);
		}
	}

	return (
		<section className="pref-stack" aria-label="Optional web retrieval">
			<form className="pref-group pref-form" onSubmit={handleSearch}>
				<div className="pref-copy">
					<h4 id="settings-web-search-heading" tabIndex={-1}>
						Search the web
					</h4>
					<p>
						Find sources by topic. Each result includes its original URL and
						retrieval time.
					</p>
				</div>
				<label htmlFor="web-search-query">Search query</label>
				<input
					id="web-search-query"
					type="text"
					placeholder="What would you like to look up?"
					value={query}
					disabled={busy}
					onChange={(e) => setQuery(e.target.value)}
				/>
				<details className="pref-disclosure">
					<summary>Search provider</summary>
					<label htmlFor="web-provider-url">
						Search provider URL (optional)
					</label>
					<input
						id="web-provider-url"
						type="url"
						placeholder="https://api.duckduckgo.com/"
						value={providerUrl}
						disabled={busy}
						onChange={(e) => setProviderUrl(e.target.value)}
					/>
				</details>
				<button type="submit" disabled={busy || !query.trim()}>
					{operation === "search" ? "Searching…" : "Search web"}
				</button>
				{searched && (
					<p role="status">
						{citations.length
							? `${citations.length} ${citations.length === 1 ? "source" : "sources"} found.`
							: "No sources found. Try a more specific query."}
					</p>
				)}
				{citations.length > 0 && (
					<ul className="pref-results" aria-label="Search results">
						{citations.map((item) => (
							<li key={`${item.url}-${item.retrievedAtIso}`}>
								<strong>{item.title}</strong>
								<p>{item.snippet}</p>
								<code>{item.url}</code>
								<small>Retrieved {item.retrievedAtIso}</small>
							</li>
						))}
					</ul>
				)}
				{error?.action === "search" && (
					<SettingsNotice kind="error">{error.text}</SettingsNotice>
				)}
			</form>
			<form className="pref-group pref-form" onSubmit={handleFetch}>
				<div className="pref-copy">
					<h4 id="settings-web-page-heading" tabIndex={-1}>
						Read a page
					</h4>
					<p>
						Fetch a text excerpt from a specific URL without opening the site.
					</p>
				</div>
				<label htmlFor="web-fetch-url">Fetch URL</label>
				<input
					id="web-fetch-url"
					type="url"
					placeholder="https://example.com/docs"
					value={fetchUrl}
					disabled={busy}
					onChange={(e) => setFetchUrl(e.target.value)}
				/>
				<button type="submit" disabled={busy || !fetchUrl.trim()}>
					{operation === "fetch" ? "Fetching…" : "Fetch page"}
				</button>
				{error?.action === "fetch" && (
					<SettingsNotice kind="error">{error.text}</SettingsNotice>
				)}
			</form>
			{document && (
				<article className="pref-result" aria-label="Fetched web source">
					<h4>{document.title}</h4>
					<p role="note">{document.untrustedNotice}</p>
					<p>
						Source: <code>{document.url}</code> · Retrieved{" "}
						{document.retrievedAtIso}
					</p>
					<pre>{document.excerpt}</pre>
				</article>
			)}
		</section>
	);
}

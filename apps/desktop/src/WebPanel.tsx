/**
 * [INPUT]: Optional user-submitted URLs and search queries, plus configurable provider URL.
 * [OUTPUT]: Explicitly consented web search citations and sanitized remote excerpts with timestamps.
 * [POS]: Never triggers network traffic automatically; treats all retrieved content as untrusted data.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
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
	const [busy, setBusy] = useState(false);
	const [citations, setCitations] = useState<SearchCitation[]>([]);
	const [document, setDocument] = useState<WebDocument | null>(null);
	const [error, setError] = useState("");

	async function handleSearch(event: React.FormEvent) {
		event.preventDefault();
		if (busy || !query.trim()) return;
		setBusy(true);
		setError("");
		try {
			const rows = await searchWebCitations(query, providerUrl);
			setCitations(rows);
		} catch (err) {
			setError(normalizeWebError(err));
		} finally {
			setBusy(false);
		}
	}

	async function handleFetch(event: React.FormEvent) {
		event.preventDefault();
		if (busy || !fetchUrl.trim()) return;
		setBusy(true);
		setError("");
		try {
			const doc = await fetchWebDocument(fetchUrl);
			setDocument(doc);
		} catch (err) {
			setError(normalizeWebError(err));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section aria-label="Optional web retrieval">
			<h2>Web retrieval</h2>
			<p>
				Optional and off by default. Qevu asks before every connection and sends
				no chat history or credentials.
			</p>
			<form onSubmit={handleSearch}>
				<label htmlFor="web-search-query">Search query</label>
				<input
					id="web-search-query"
					type="text"
					value={query}
					disabled={busy}
					onChange={(e) => setQuery(e.target.value)}
				/>
				<label htmlFor="web-provider-url">Search provider URL (optional)</label>
				<input
					id="web-provider-url"
					type="url"
					placeholder="https://api.duckduckgo.com/"
					value={providerUrl}
					disabled={busy}
					onChange={(e) => setProviderUrl(e.target.value)}
				/>
				<button type="submit" disabled={busy || !query.trim()}>
					Search web
				</button>
			</form>
			<form onSubmit={handleFetch}>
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
					Fetch page
				</button>
			</form>
			{error && <p role="alert">{error}</p>}
			{citations.length > 0 && (
				<ul>
					{citations.map((item) => (
						<li key={`${item.url}-${item.retrievedAtIso}`}>
							<strong>{item.title}</strong> — <code>{item.url}</code> (retrieved{" "}
							{item.retrievedAtIso})<p>{item.snippet}</p>
						</li>
					))}
				</ul>
			)}
			{document && (
				<article aria-label="Fetched web source">
					<p role="note">{document.untrustedNotice}</p>
					<h3>{document.title}</h3>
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

/**
 * [INPUT]: Explicit form submissions use searchWebCitations and fetchWebDocument from lib/ipc/web.
 * [OUTPUT]: WebPanel presents per-request feedback and inert, timestamped sources styled by web-panel.css.
 * [POS]: SettingsPage owns navigation. Native commands own validation, consent and all network access.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useState } from "react";
import {
	fetchWebDocument,
	type SearchCitation,
	searchWebCitations,
	type WebDocument,
} from "./lib/ipc/web";
import { Button, SettingsGroup, SettingsRow } from "./ui/primitives";
import "./web-panel.css";

type Action = "search" | "fetch";
type Retrieval =
	| { state: "pending"; action: Action }
	| { state: "error"; action: Action; message: string }
	| { state: "results"; citations: SearchCitation[] }
	| { state: "page"; document: WebDocument };

function normalizeWebError(err: unknown) {
	const msg =
		err instanceof Error
			? err.message
			: typeof err === "string"
				? err
				: "Web retrieval unavailable.";
	if (/consent denied/i.test(msg)) {
		return "Network consent denied. No request was sent.";
	}
	if (/offline|unreachable/i.test(msg)) {
		return "Offline or destination unreachable. Check your connection and try again.";
	}
	if (/timed out/i.test(msg)) {
		return "Request timed out. Try again in a moment.";
	}
	return msg;
}

function sourceHost(url: string) {
	try {
		return new URL(url).host;
	} catch {
		return "";
	}
}

function WebSource({ source }: { source: SearchCitation | WebDocument }) {
	const isPage = "excerpt" in source;
	const host = sourceHost(source.url);
	const text = isPage ? source.excerpt : source.snippet;

	return (
		<article
			className="qv-settings-source"
			aria-label={isPage ? "Fetched web source" : undefined}
		>
			<div className="web-source-meta">
				{host && <bdi dir="ltr">{host}</bdi>}
				<span>
					Retrieved{" "}
					<time dateTime={source.retrievedAtIso}>{source.retrievedAtIso}</time>
				</span>
			</div>
			<h4 dir="auto">{source.title || host || "Untitled source"}</h4>
			{isPage && <p role="note">{source.untrustedNotice}</p>}
			<p className="web-excerpt" dir="auto">
				{text.trim() ? text : "No readable text was returned."}
			</p>
			<div className="web-source-url" dir="ltr">
				<span className="sr-only">Source URL </span>
				<bdi>{source.url}</bdi>
			</div>
		</article>
	);
}

export function WebPanel() {
	const [query, setQuery] = useState("");
	const [providerUrl, setProviderUrl] = useState("");
	const [fetchUrl, setFetchUrl] = useState("");
	const [retrieval, setResult] = useState<Retrieval | null>(null);
	const busy = retrieval?.state === "pending";
	const error = retrieval?.state === "error" ? retrieval : null;
	const citations = retrieval?.state === "results" ? retrieval.citations : null;

	async function submit(event: React.FormEvent, action: Action) {
		event.preventDefault();
		if (busy || !(action === "search" ? query : fetchUrl).trim()) return;
		setResult({ state: "pending", action });
		try {
			if (action === "search") {
				const citations = await searchWebCitations(query.trim(), providerUrl);
				setResult({ state: "results", citations });
			} else {
				const document = await fetchWebDocument(fetchUrl.trim());
				setResult({ state: "page", document });
			}
		} catch (err) {
			setResult({ state: "error", action, message: normalizeWebError(err) });
		}
	}

	return (
		<section className="web-panel" aria-label="Optional web retrieval">
			<SettingsGroup
				title={<label htmlFor="web-search-query">Search the web</label>}
				description="You approve each request. The provider receives your query without chat history or credentials."
			>
				<form
					onSubmit={(event) => void submit(event, "search")}
					onChange={() => {
						if (error?.action === "search") setResult(null);
					}}
				>
					<div className="web-action">
						<div className="web-query">
							<svg
								aria-hidden="true"
								width="16"
								height="16"
								viewBox="0 0 20 20"
								fill="none"
								stroke="currentColor"
								strokeWidth="2"
								strokeLinecap="round"
							>
								<circle cx="8.25" cy="8.25" r="6" />
								<path d="m12.75 12.75 5 5" />
							</svg>
							<input
								id="web-search-query"
								type="search"
								placeholder="Enter a search query"
								autoComplete="off"
								spellCheck={false}
								value={query}
								disabled={busy}
								onChange={(event) => setQuery(event.target.value)}
							/>
						</div>
						<Button
							variant="primary"
							type="submit"
							disabled={busy || !query.trim()}
						>
							{busy && retrieval.action === "search"
								? "Searching…"
								: error?.action === "search"
									? "Retry search"
									: "Search web"}
						</Button>
					</div>
					<details className="web-provider">
						<summary>
							Search provider
							<bdi>
								{providerUrl.trim()
									? sourceHost(providerUrl) || "Custom URL"
									: "DuckDuckGo"}
							</bdi>
						</summary>
						<SettingsRow
							label="Provider URL (optional)"
							htmlFor="web-provider-url"
							description="Leave blank to use DuckDuckGo."
						>
							<input
								id="web-provider-url"
								type="url"
								placeholder="https://api.duckduckgo.com/"
								autoComplete="off"
								spellCheck={false}
								value={providerUrl}
								disabled={busy}
								onInvalid={(event) => {
									const details = event.currentTarget.closest("details");
									if (details) details.open = true;
								}}
								onChange={(event) => setProviderUrl(event.target.value)}
							/>
						</SettingsRow>
					</details>
					{error?.action === "search" && <p role="alert">{error.message}</p>}
					{citations?.length === 0 && (
						<p role="status">No results. Try another search query.</p>
					)}
				</form>
			</SettingsGroup>
			<SettingsGroup
				title={<label htmlFor="web-fetch-url">Read a page</label>}
				description="Approve a public URL to preview its text without running page scripts."
			>
				<form onSubmit={(event) => void submit(event, "fetch")}>
					<div className="web-action">
						<input
							id="web-fetch-url"
							type="url"
							placeholder="Paste a public page URL"
							autoComplete="off"
							spellCheck={false}
							value={fetchUrl}
							disabled={busy}
							onChange={(event) => {
								setFetchUrl(event.target.value);
								if (error?.action === "fetch") setResult(null);
							}}
						/>
						<Button type="submit" disabled={busy || !fetchUrl.trim()}>
							{busy && retrieval.action === "fetch"
								? "Fetching…"
								: error?.action === "fetch"
									? "Retry fetch"
									: "Fetch page"}
						</Button>
					</div>
					{error?.action === "fetch" && <p role="alert">{error.message}</p>}
				</form>
			</SettingsGroup>
			<div role="status" className="sr-only">
				{busy &&
					(retrieval.action === "search" ? "Searching…" : "Fetching page…")}
				{citations &&
					citations.length > 0 &&
					`${citations.length} search results`}
				{retrieval?.state === "page" && "Page retrieved."}
			</div>
			{citations && citations.length > 0 && (
				<SettingsGroup title="Search results">
					{citations.map((item) => (
						<WebSource
							key={`${item.url}:${item.retrievedAtIso}:${item.title}`}
							source={item}
						/>
					))}
				</SettingsGroup>
			)}
			{retrieval?.state === "page" && (
				<SettingsGroup title="Page text">
					<WebSource source={retrieval.document} />
				</SettingsGroup>
			)}
		</section>
	);
}

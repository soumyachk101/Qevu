/**
 * [INPUT]: The chat sidebar supplies the privacy mode and selection callback.
 * [OUTPUT]: ConversationSearch reports the selected conversation ID and title.
 * [POS]: Each privacy mode owns its input. Each phrase owns its result list.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useEffect, useState } from "react";
import type { Conversation } from "./lib/ipc/chat";
import { searchConversations } from "./lib/ipc/conversation-search";

interface SearchProps {
	temporary: boolean;
	onSelect: (id: string, title: string) => void;
}

function Results({
	temporary,
	query,
	onSelect,
}: SearchProps & { query: string }) {
	const [rows, setRows] = useState<Conversation[] | null>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		let current = true;
		const timer = window.setTimeout(async () => {
			try {
				const matches = await searchConversations(temporary, query);
				if (current) setRows(matches);
			} catch {
				if (current) setFailed(true);
			}
		}, 150);
		return () => {
			current = false;
			window.clearTimeout(timer);
		};
	}, [temporary, query]);

	if (failed) return <p role="alert">Couldn’t search conversations.</p>;
	if (!rows) return <p role="status">Searching…</p>;
	if (!rows.length) return <p role="status">No matching conversations.</p>;
	return (
		<ul aria-label="Matching conversations">
			{rows.map(({ id, title }) => (
				<li key={id}>
					<button type="button" onClick={() => onSelect(id, title)}>
						{title}
					</button>
				</li>
			))}
		</ul>
	);
}

function ScopedSearch({ temporary, onSelect }: SearchProps) {
	const [input, setInput] = useState("");
	const query = input.trim();
	return (
		<search aria-label="Conversation history">
			<label htmlFor="conversation-search">Search conversations</label>
			<input
				id="conversation-search"
				type="search"
				placeholder="Search history (⌘K)"
				autoComplete="off"
				spellCheck={false}
				maxLength={256}
				value={input}
				onChange={(event) => setInput(event.currentTarget.value)}
			/>
			{query && (
				<Results
					key={query}
					query={query}
					temporary={temporary}
					onSelect={onSelect}
				/>
			)}
		</search>
	);
}

export function ConversationSearch(props: SearchProps) {
	return (
		<ScopedSearch key={props.temporary ? "temporary" : "saved"} {...props} />
	);
}

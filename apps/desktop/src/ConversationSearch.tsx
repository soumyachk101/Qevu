/**
 * [INPUT]: Chat supplies the privacy mode, selection callback and current ID. Typed IPC searches that mode.
 * [OUTPUT]: ConversationSearch shows scoped matches and counts. Clear and retry return focus to the field.
 * [POS]: Search owns the query and request lifetime. Switching stores resets both. ConversationList renders rows.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useEffect, useRef, useState } from "react";
import { ConversationList } from "./chat/ConversationSidebar";
import type { Conversation } from "./lib/ipc/chat";
import { searchConversations } from "./lib/ipc/conversation-search";
import { Button, IconButton } from "./ui/primitives";
import "./secondary-pages.css";

interface SearchProps {
	temporary: boolean;
	currentId?: string | null;
	onSelect: (id: string, title: string) => void;
}

function Results({
	temporary,
	query,
	currentId,
	onSelect,
	onRetry,
}: SearchProps & { query: string; onRetry: () => void }) {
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

	if (failed) {
		return (
			<div className="search-feedback">
				<p role="alert">
					{temporary
						? "Couldn’t search this temporary session."
						: "Couldn’t search conversations."}
				</p>
				<Button onClick={onRetry}>Retry search</Button>
			</div>
		);
	}
	if (!rows) {
		return (
			<p className="search-feedback" role="status">
				Searching conversations…
			</p>
		);
	}
	if (!rows.length) {
		return (
			<p className="search-feedback" role="status">
				{temporary
					? "No matching conversations in this session."
					: "No matching conversations."}{" "}
				Try a different phrase or clear the search.
			</p>
		);
	}
	return (
		<div className="search-matches">
			<p className="search-count" role="status">
				{rows.length} {rows.length === 1 ? "match" : "matches"}
				{temporary && " in this session"}
			</p>
			<ConversationList
				items={rows}
				currentId={currentId}
				label="Matching conversations"
				onSelect={onSelect}
			/>
		</div>
	);
}

function ScopedSearch({ temporary, currentId, onSelect }: SearchProps) {
	const [input, setInput] = useState("");
	const [attempt, setAttempt] = useState(0);
	const field = useRef<HTMLInputElement>(null);
	const query = input.trim();

	function clearSearch() {
		setInput("");
		field.current?.focus();
	}

	return (
		<form
			onSubmit={(event) => event.preventDefault()}
			className="conversation-search"
			aria-label="Conversation history"
			data-filtering={Boolean(query)}
			onKeyDown={(event) => {
				if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
					return;
				if (event.key === "Escape" && input) {
					event.preventDefault();
					event.stopPropagation();
					clearSearch();
				}
				if (event.target !== field.current) return;
				if (event.key !== "ArrowDown" && event.key !== "Enter") return;
				const first = event.currentTarget
					.closest(".chat-sidebar")
					?.querySelector<HTMLButtonElement>(
						query
							? ".search-matches .conversation-row"
							: ".conversation-groups .conversation-row",
					);
				if (!first) return;
				event.preventDefault();
				if (event.key === "ArrowDown") first.focus();
				else if (query) first.click();
			}}
		>
			<div className="search-field">
				<label htmlFor="conversation-search">
					<span className="sr-only">Search conversations</span>
					<svg
						width="16"
						height="16"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="2"
						strokeLinecap="round"
						aria-hidden="true"
					>
						<circle cx="10.5" cy="10.5" r="7" />
						<path d="m16 16 5 5" />
					</svg>
				</label>
				<input
					ref={field}
					id="conversation-search"
					type="search"
					placeholder={temporary ? "Search this session" : "Search saved chats"}
					aria-keyshortcuts="Meta+K Control+K"
					autoComplete="off"
					spellCheck={false}
					maxLength={256}
					value={input}
					onChange={(event) => setInput(event.currentTarget.value)}
				/>
				{input ? (
					<IconButton label="Clear search" onClick={clearSearch}>
						<svg
							width="14"
							height="14"
							viewBox="0 0 16 16"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.6"
							strokeLinecap="round"
							aria-hidden="true"
						>
							<path d="m4 4 8 8M12 4l-8 8" />
						</svg>
					</IconButton>
				) : (
					<kbd>{navigator.platform.startsWith("Mac") ? "⌘K" : "Ctrl+K"}</kbd>
				)}
			</div>
			{query && (
				<Results
					key={`${attempt}:${query}`}
					query={query}
					temporary={temporary}
					currentId={currentId}
					onSelect={onSelect}
					onRetry={() => {
						field.current?.focus();
						setAttempt((count) => count + 1);
					}}
				/>
			)}
		</form>
	);
}

export function ConversationSearch(props: SearchProps) {
	return (
		<ScopedSearch key={props.temporary ? "temporary" : "saved"} {...props} />
	);
}

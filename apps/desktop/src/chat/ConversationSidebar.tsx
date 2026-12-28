/**
 * [INPUT]: Chat supplies scoped history, live activity, search and actions. Tauri supplies the Qevu icon.
 * [OUTPUT]: ConversationSidebar orders history by local activity. ConversationList renders history and search rows.
 * [POS]: The sidebar owns branding, creation and row navigation. Chat owns selection and storage.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import icon from "../../src-tauri/icons/icon.png";
import type { Conversation } from "../lib/ipc/chat";
import { Button } from "../ui/primitives";

type ListProps = {
	items: readonly Conversation[];
	currentId?: string | null;
	onSelect: (id: string, title: string) => void;
};

export type ConversationSidebarProps = ListProps & {
	workspaceNav?: ReactNode;
	activity: ReadonlyMap<string, number>;
	temporary: boolean;
	loading: boolean;
	creating: boolean;
	error: string;
	search: ReactNode;
	onCreate: () => void;
	onReload: () => void;
};

export function ConversationList({
	items,
	currentId,
	onSelect,
	label,
}: ListProps & { label: string }) {
	return (
		<ul aria-label={label}>
			{items.map(({ id, title }) => {
				const name = title.trim() || "New conversation";
				return (
					<li key={id}>
						<Button
							variant="quiet"
							className="conversation-row"
							title={name}
							aria-current={id === currentId ? "true" : undefined}
							onClick={() => onSelect(id, title)}
						>
							<span dir="auto">{name}</span>
						</Button>
					</li>
				);
			})}
		</ul>
	);
}

function midnight(offset = 0) {
	const day = new Date();
	day.setHours(0, 0, 0, 0);
	return day.setDate(day.getDate() + offset);
}

function groupConversations(
	items: readonly Conversation[],
	activity: ReadonlyMap<string, number>,
	temporary: boolean,
) {
	const groups = [
		{ label: "Today", since: midnight() },
		{ label: "Yesterday", since: midnight(-1) },
		{ label: "Previous 7 days", since: midnight(-7) },
	];
	const remaining = temporary ? "Temporary conversations" : "Recent";
	const sections = new Map<string, Conversation[]>();
	for (const { label } of groups) sections.set(label, []);
	sections.set(remaining, []);
	const latest = (item: Conversation) =>
		Math.max(item.updatedAt ?? 0, activity.get(item.id) ?? 0);
	for (const item of [...items].sort((a, b) => latest(b) - latest(a))) {
		const timestamp = latest(item);
		const group = groups.find(({ since }) => timestamp >= since);
		sections.get(group?.label ?? remaining)?.push(item);
	}
	return Array.from(sections).filter(([, rows]) => rows.length);
}

export function ConversationSidebar({
	workspaceNav,
	items,
	currentId,
	activity,
	temporary,
	loading,
	creating,
	error,
	search,
	onSelect,
	onCreate,
	onReload,
}: ConversationSidebarProps) {
	const history = useRef<HTMLDivElement>(null);
	const [today, setToday] = useState(midnight);
	useEffect(() => {
		const tomorrow = new Date(today);
		tomorrow.setDate(tomorrow.getDate() + 1);
		const timer = window.setTimeout(
			() => setToday(midnight()),
			tomorrow.getTime() - Date.now(),
		);
		return () => window.clearTimeout(timer);
	}, [today]);

	useEffect(() => {
		if (currentId) {
			history.current
				?.querySelector('[aria-current="true"]')
				?.scrollIntoView?.({ block: "nearest" });
		}
	}, [currentId]);

	return (
		<nav
			id="chat-sidebar-panel"
			className="chat-sidebar"
			aria-label="Conversation history"
			onKeyDown={(event) => {
				if (event.defaultPrevented || event.nativeEvent.isComposing) return;
				if (!(event.target instanceof HTMLButtonElement)) return;
				if (!event.target.matches(".conversation-row")) return;
				const list = event.target.closest(
					".conversation-groups, .search-matches",
				);
				if (!list) return;
				const rows = Array.from(
					list.querySelectorAll<HTMLButtonElement>(".conversation-row"),
				);
				const index = rows.indexOf(event.target);
				switch (event.key) {
					case "ArrowDown":
						rows[index + 1]?.focus();
						break;
					case "ArrowUp":
						if (index > 0) rows[index - 1].focus();
						else document.getElementById("conversation-search")?.focus();
						break;
					case "Home":
						rows[0]?.focus();
						break;
					case "End":
						rows.at(-1)?.focus();
						break;
					default:
						return;
				}
				event.preventDefault();
			}}
		>
			<div className="sidebar-brand">
				<img src={icon} alt="" width="24" height="24" draggable={false} />
				<span className="sidebar-wordmark">qevu</span>
			</div>
			{workspaceNav}
			<Button
				variant="quiet"
				className="new-chat-btn"
				disabled={creating || loading}
				onClick={onCreate}
				aria-keyshortcuts="Meta+N Control+N"
				data-shortcut={navigator.platform.startsWith("Mac") ? "⌘N" : "Ctrl+N"}
			>
				<svg
					width="15"
					height="15"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.9"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M12 5v14M5 12h14" />
				</svg>
				{creating ? "Creating…" : "New conversation"}
			</Button>
			{search}
			{error && (
				<div className="history-error" role="alert">
					<p>{error}</p>
					<Button onClick={onReload}>Reload list</Button>
				</div>
			)}
			<div className="conversation-groups" ref={history}>
				{loading && !items.length && (
					<p role="status">Loading conversations…</p>
				)}
				{!loading && !error && !items.length && (
					<p>{temporary ? "No temporary chats yet." : "No saved chats yet."}</p>
				)}
				{groupConversations(items, activity, temporary).map(([label, rows]) => (
					<div key={label} className="chat-sidebar-header">
						<h3>{label}</h3>
						<ConversationList
							items={rows}
							label={label}
							currentId={currentId}
							onSelect={onSelect}
						/>
					</div>
				))}
			</div>
		</nav>
	);
}

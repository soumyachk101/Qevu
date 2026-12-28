/**
 * [INPUT]: Typed chat IPC lists and creates conversations in one privacy scope.
 * [OUTPUT]: useConversations shares one creation lock across first send, sidebar and shortcuts.
 * [POS]: Chat keeps the draft workspace mounted when its first native ID arrives.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { type Conversation, listChats, newChat } from "./lib/ipc/chat";

function compact() {
	return window.matchMedia?.("(max-width: 38rem)")?.matches ?? false;
}

export function useConversations(active: boolean, workspaceRevision: number) {
	const [temporary, setTemporary] = useState(false);
	const [collapsed, setCollapsed] = useState(compact);
	const [items, setItems] = useState<Conversation[]>([]);
	const [currentId, setCurrentId] = useState<string | null>(null);
	const [draftId, setDraftId] = useState<string | null>(null);
	const [activity, setActivity] = useState(new Map<string, number>());
	const [loading, setLoading] = useState(true);
	const [creating, setCreating] = useState(false);
	const [error, setError] = useState("");
	const request = useRef(0);
	const creation = useRef<symbol | null>(null);
	const match = useRef<Conversation | null>(null);
	const focusComposer = useRef(false);
	const focusSearch = useRef(false);

	const refresh = useCallback(async () => {
		const version = ++request.current;
		setLoading(true);
		setError("");
		try {
			const rows = await listChats(temporary);
			if (request.current !== version) return;
			const pinned = match.current;
			const result =
				pinned && !rows.some((row) => row.id === pinned.id)
					? [pinned, ...rows]
					: rows;
			setItems(result);
			setCurrentId((id) =>
				result.some((row) => row.id === id) ? id : (rows[0]?.id ?? null),
			);
		} catch {
			if (request.current === version) setError("Couldn’t list conversations.");
		} finally {
			if (request.current === version) setLoading(false);
		}
	}, [temporary]);

	useEffect(() => {
		void refresh();
		return () => {
			request.current++;
			creation.current = null;
		};
	}, [refresh]);

	const resetScope = useCallback(
		(next: boolean) => {
			request.current++;
			creation.current = null;
			match.current = null;
			focusComposer.current = false;
			setItems([]);
			setCurrentId(null);
			setDraftId(null);
			setActivity(new Map());
			setCreating(false);
			setLoading(true);
			setError("");
			if (next === temporary) void refresh();
			else setTemporary(next);
		},
		[refresh, temporary],
	);

	const revision = useRef(workspaceRevision);
	useEffect(() => {
		if (revision.current === workspaceRevision) return;
		revision.current = workspaceRevision;
		resetScope(false);
	}, [workspaceRevision, resetScope]);

	const markActivity = useCallback((id: string) => {
		const now = Date.now();
		setActivity((dates) => new Map(dates).set(id, now));
	}, []);

	const create = useCallback(
		async (fromDraft = false) => {
			if (creation.current || loading) return;
			const token = Symbol();
			creation.current = token;
			setCreating(true);
			setError("");
			try {
				const id = await newChat(temporary);
				if (creation.current !== token) return;
				request.current++;
				setLoading(false);
				markActivity(id);
				const row = { id, title: "New conversation" };
				setItems((rows) => [row, ...rows.filter((row) => row.id !== id)]);
				match.current = row;
				focusComposer.current = true;
				if (!currentId) setDraftId(id);
				setCurrentId(id);
				if (compact()) setCollapsed(true);
				return id;
			} catch {
				if (!fromDraft && creation.current === token)
					setError(
						"Couldn’t create a conversation. Try New conversation again.",
					);
			} finally {
				if (creation.current === token) {
					creation.current = null;
					setCreating(false);
				}
			}
		},
		[loading, temporary, markActivity, currentId],
	);

	function select(id: string, title: string) {
		creation.current = null;
		setCreating(false);
		const row = { id, title };
		match.current = row;
		setItems((rows) =>
			rows.some((item) => item.id === id) ? rows : [row, ...rows],
		);
		setCurrentId(id);
		if (compact()) {
			focusComposer.current = true;
			setCollapsed(true);
		}
	}

	useEffect(() => {
		if (!active) return;
		if (!collapsed && focusSearch.current) {
			focusSearch.current = false;
			document.getElementById("conversation-search")?.focus();
		} else if (currentId && focusComposer.current) {
			focusComposer.current = false;
			document.getElementById("chat-message")?.focus();
		}
	}, [active, collapsed, currentId]);

	useEffect(() => {
		if (!active) return;
		function shortcut(event: KeyboardEvent) {
			if (
				event.isComposing ||
				event.defaultPrevented ||
				!(event.metaKey || event.ctrlKey)
			)
				return;
			switch (event.key.toLowerCase()) {
				case "k":
					event.preventDefault();
					if (collapsed) {
						focusSearch.current = true;
						setCollapsed(false);
					} else document.getElementById("conversation-search")?.focus();
					break;
				case "n":
					event.preventDefault();
					if (!event.repeat) void create();
					break;
			}
		}
		window.addEventListener("keydown", shortcut);
		return () => window.removeEventListener("keydown", shortcut);
	}, [active, create, collapsed]);

	return {
		collapsed,
		setCollapsed,
		resetScope,
		markActivity,
		workspaceKey: currentId === draftId ? "draft" : currentId,
		createForSend: () => create(true),
		conversation: items.find((row) => row.id === currentId),
		sidebar: {
			temporary,
			items,
			activity,
			currentId,
			loading,
			creating,
			error,
			onReload: refresh,
			onCreate: () => void create(),
			onSelect: select,
		},
	};
}

/**
 * [INPUT]: Saved chat history supplies candidate sources. Native commands own consent and facts.
 * [OUTPUT]: PersonalMemory exposes opt-in, fact review, provenance, scoped edits, delete and clear.
 * [POS]: The selected saved conversation owns the panel and its drafts.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Message } from "./lib/ipc/chat";
import {
	addMemory,
	clearMemory,
	deleteMemory,
	editMemory,
	listMemory,
	type MemoryFact,
	type MemoryPage,
	memoryEnabled,
	setMemoryEnabled,
} from "./lib/ipc/memory";
import { Button } from "./ui/primitives";
import "./personal-memory.css";

interface Props {
	conversationId: string;
	messages: Message[];
}

type Draft =
	| { kind: "add"; ordinal: number; text: string }
	| { kind: "edit"; id: string; text: string };

function formatTimestamp(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "";
	return new Date(ms).toLocaleString();
}

function MemoryControls({ conversationId, messages }: Props) {
	const [enabled, setEnabled] = useState<boolean | null>(null);
	const [page, setPage] = useState<MemoryPage | null>(null);
	const [busy, setBusy] = useState(true);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [draft, setDraft] = useState<Draft | null>(null);
	const [confirmClear, setConfirmClear] = useState(false);
	const request = useRef(0);
	const sources = messages.filter(
		(message) => message.role === "user" && message.content.trim().length > 0,
	);

	const readPage = useCallback(
		async (version: number, after: MemoryPage["next"]) => {
			try {
				const result = await listMemory(conversationId, after);
				if (version !== request.current) return;
				setPage((old) => ({
					items:
						after === null
							? result.items
							: [...(old?.items ?? []), ...result.items],
					next: result.next,
				}));
			} catch {
				if (version === request.current) setError("Couldn’t load saved facts.");
			}
		},
		[conversationId],
	);

	const initialize = useCallback(async () => {
		const version = ++request.current;
		setBusy(true);
		setError("");
		setConfirmClear(false);
		try {
			const consent = await memoryEnabled();
			if (version !== request.current) return;
			setEnabled(consent);
			await readPage(version, null);
		} catch {
			if (version === request.current)
				setError("Couldn’t read the memory setting.");
		} finally {
			if (version === request.current) setBusy(false);
		}
	}, [readPage]);

	useEffect(() => {
		void initialize();
		return () => {
			request.current++;
		};
	}, [initialize]);

	async function change(
		write: () => Promise<unknown>,
		onSuccess: (version: number) => Promise<void> | void,
		failure: string,
	) {
		if (busy) return;
		const version = ++request.current;
		setBusy(true);
		setError("");
		setNotice("");
		try {
			await write();
			if (version === request.current) await onSuccess(version);
		} catch {
			if (version === request.current) setError(failure);
		} finally {
			if (version === request.current) setBusy(false);
		}
	}

	function toggle(value: boolean) {
		void change(
			() => setMemoryEnabled(value),
			async (version) => {
				setEnabled(value);
				setDraft(null);
				setConfirmClear(false);
				setNotice(
					value ? "Personal memory enabled." : "Personal memory disabled.",
				);
				setPage(null);
				await readPage(version, null);
			},
			"Couldn’t change the memory setting.",
		);
	}

	async function loadMore() {
		if (busy) return;
		const version = ++request.current;
		setBusy(true);
		setError("");
		await readPage(version, page?.next ?? null);
		if (version === request.current) setBusy(false);
	}

	function save() {
		const text = draft?.text.trim();
		if (!draft || !text) return;
		void change(
			() =>
				draft.kind === "add"
					? addMemory(conversationId, draft.ordinal, text)
					: editMemory(conversationId, draft.id, text),
			async (version) => {
				setDraft(null);
				setNotice("Fact saved.");
				setPage(null);
				await readPage(version, null);
			},
			"Couldn’t save the fact. Review the text and try again.",
		);
	}

	function remove(fact: MemoryFact) {
		void change(
			() => deleteMemory(conversationId, fact.id),
			() => {
				setPage(
					(old) =>
						old && {
							...old,
							items: old.items.filter((item) => item.id !== fact.id),
						},
				);
				if (draft?.kind === "edit" && draft.id === fact.id) setDraft(null);
				setConfirmClear(false);
				setNotice("Fact deleted.");
			},
			"Couldn’t delete the fact. Try again.",
		);
	}

	function clearAll() {
		void change(
			() => clearMemory(conversationId),
			() => {
				setPage({ items: [], next: null });
				setDraft(null);
				setConfirmClear(false);
				setNotice("All saved facts cleared.");
			},
			"Couldn’t clear saved facts. Try again.",
		);
	}

	return (
		<div className="memory-controls">
			<label>
				<input
					type="checkbox"
					checked={enabled === true}
					disabled={busy || enabled === null}
					onChange={(event) => toggle(event.target.checked)}
				/>{" "}
				Enable personal memory
			</label>
			{enabled === null && !busy && (
				<Button onClick={initialize}>Retry memory setting</Button>
			)}
			{enabled === false && (
				<p className="memory-disabled-note">
					Personal memory is off. Existing facts are not used in replies until
					re-enabled.
				</p>
			)}
			{enabled && (
				<>
					<label>
						Save a fact from a message
						<select
							disabled={busy || !sources.length}
							value={draft?.kind === "add" ? draft.ordinal : ""}
							onChange={(event) => {
								const source = sources.find(
									(row) => row.ordinal === Number(event.target.value),
								);
								setDraft(
									source
										? {
												kind: "add",
												ordinal: source.ordinal,
												text: source.content,
											}
										: null,
								);
								setNotice("");
							}}
						>
							<option value="">
								{sources.length
									? "Choose a saved message"
									: "No saved user messages"}
							</option>
							{sources.map((row) => (
								<option key={row.ordinal} value={row.ordinal}>
									Message {row.ordinal} · {row.content.slice(0, 80)}
								</option>
							))}
						</select>
					</label>
					{draft && (
						<form
							onSubmit={(event) => {
								event.preventDefault();
								save();
							}}
						>
							<label>
								{draft.kind === "add" ? "Review fact text" : "Edit fact text"}
								<textarea
									rows={2}
									value={draft.text}
									disabled={busy}
									onChange={(event) =>
										setDraft({ ...draft, text: event.target.value })
									}
								/>
							</label>
							<div className="memory-actions">
								<Button
									variant="primary"
									type="submit"
									disabled={busy || !draft.text.trim()}
								>
									Save fact
								</Button>
								<Button
									variant="default"
									disabled={busy}
									onClick={() => setDraft(null)}
								>
									Cancel
								</Button>
							</div>
						</form>
					)}
				</>
			)}
			{page &&
				(page.items.length ? (
					<>
						<ul aria-label="Saved facts in this conversation">
							{page.items.map((fact) => {
								const updated = formatTimestamp(fact.updatedAt);
								return (
									<li key={fact.id}>
										<p>{fact.text}</p>
										<div className="memory-provenance">
											{fact.sourceConversationId === conversationId ? (
												<a href={`#message-${fact.sourceOrdinal}`}>
													Source · message {fact.sourceOrdinal}
												</a>
											) : (
												<small>
													Source · conversation {fact.sourceConversationId},
													message {fact.sourceOrdinal}
												</small>
											)}
											{updated && <small> · Updated {updated}</small>}
										</div>
										<div className="memory-actions">
											{enabled && (
												<Button
													variant="quiet"
													disabled={busy}
													onClick={() => {
														setDraft({
															kind: "edit",
															id: fact.id,
															text: fact.text,
														});
														setNotice("");
													}}
												>
													Edit
												</Button>
											)}
											<Button
												variant="quiet"
												disabled={busy}
												onClick={() => remove(fact)}
											>
												Delete
											</Button>
										</div>
									</li>
								);
							})}
						</ul>
						<div className="memory-clear-confirm">
							{confirmClear ? (
								<>
									<Button
										variant="destructive"
										disabled={busy}
										onClick={clearAll}
									>
										Confirm clear all
									</Button>
									<Button
										disabled={busy}
										onClick={() => setConfirmClear(false)}
									>
										Cancel clear
									</Button>
								</>
							) : (
								<Button
									variant="quiet"
									disabled={busy}
									onClick={() => {
										setConfirmClear(true);
										setNotice("");
									}}
								>
									Clear all facts
								</Button>
							)}
						</div>
					</>
				) : (
					enabled && <p>No saved facts in this conversation.</p>
				))}
			{(page?.next != null || (!page && !busy)) && (
				<Button disabled={busy} onClick={loadMore}>
					{page ? "Load more facts" : "Reload saved facts"}
				</Button>
			)}
			{error && <p role="alert">{error}</p>}
			<p role="status">{busy ? "Updating personal memory…" : notice}</p>
		</div>
	);
}

export function PersonalMemory(props: Props) {
	const [opened, setOpened] = useState(false);
	return (
		<details
			className="personal-memory"
			onToggle={(event) => {
				if (event.currentTarget.open) setOpened(true);
			}}
		>
			<summary>Personal memory</summary>
			{opened && <MemoryControls key={props.conversationId} {...props} />}
		</details>
	);
}

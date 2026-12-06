/**
 * [INPUT]: Native chat and search provide scoped histories, run events and search matches.
 * [OUTPUT]: Chat presents scoped search, an offline Markdown transcript and a streaming composer.
 * [POS]: Each conversation view owns its draft and retires its channel when the selection changes.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { ConversationSearch } from "./ConversationSearch";
import { ImageAttachmentBar } from "./ImageAttachmentBar";
import {
	discardPreparedImage,
	pickAndPrepareImage,
	type StagedImageInfo,
	type VisionCapabilities,
	visionCapabilities,
} from "./lib/ipc/media";
import { PersonalMemory } from "./PersonalMemory";
import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import {
	type Branch,
	type ExportPayload,
	createBranch,
	deleteBranch,
	exportBranch,
	listBranches,
} from "./lib/ipc/backup";
import {
	type Budget,
	type ChatEvent,
	type Conversation,
	historyPage,
	listChats,
	type Message,
	newChat,
	sendChat,
	stopChat,
	type VerifiedCitation,
} from "./lib/ipc/chat";

const Markdown = lazy(async () => ({
	default: (await import("./MessageContent")).MessageContent,
}));

function AssistantText({
	text,
	streaming = false,
}: {
	text: string;
	streaming?: boolean;
}) {
	return (
		<Suspense fallback={<p>{text}</p>}>
			<Markdown text={text} streaming={streaming} />
		</Suspense>
	);
}

function sendError(error: unknown) {
	const code =
		typeof error === "object" && error !== null && "code" in error
			? String(error.code)
			: String(error);
	if (code === "MemoryPressure")
		return "Your computer is low on memory. Free some memory and try again.";
	if (/context|overflow|too.?long|token.?limit/i.test(code))
		return "This message exceeds the available context. Shorten it and try again.";
	if (/busy|active.?run/i.test(code))
		return "Another response is in progress. Try again when it finishes.";
	if (/missing|model|resource/i.test(code))
		return "The model is unavailable. Check Local models and try again.";
	return "Couldn't generate a response. Check Local models and try again.";
}

interface Run {
	id: string | null;
	sequence: number;
	terminal: boolean;
}

function CitationLinks({
	citations,
	onOpenCitation,
}: {
	citations?: VerifiedCitation[];
	onOpenCitation?: (citation: VerifiedCitation) => void;
}) {
	if (!citations?.length) return null;
	return (
		<section className="chat-citations" aria-label="Verified citations">
			{citations.map((cite) => {
				const loc = cite.page
					? `p. ${cite.page}, lines ${cite.lineStart}–${cite.lineEnd}`
					: `lines ${cite.lineStart}–${cite.lineEnd}`;
				return (
					<button
						key={`${cite.citationId}-${cite.chunkId}`}
						type="button"
						className="citation-link"
						onClick={() => onOpenCitation?.(cite)}
					>
						[{cite.citationId}] {cite.displayName} ({loc})
					</button>
				);
			})}
		</section>
	);
}

function ConversationView({
	temporary,
	conversation,
	refreshTitles,
	selectedProjectId,
	selectedProjectName,
	onOpenCitation,
}: {
	temporary: boolean;
	conversation: Conversation;
	refreshTitles: () => void;
	selectedProjectId: string | null;
	selectedProjectName: string | null;
	onOpenCitation?: (citation: VerifiedCitation) => void;
}) {
	const [messages, setMessages] = useState<Message[]>([]);
	const [loading, setLoading] = useState(true);
	const [historyError, setHistoryError] = useState(false);
	const [draft, setDraft] = useState("");
	const [phase, setPhase] = useState<
		"idle" | "starting" | "streaming" | "stopping" | "refreshing"
	>("idle");
	const [live, setLive] = useState<{
		input: string;
		output: string;
		citations?: VerifiedCitation[];
		abstained?: boolean;
		invalidCitationIds?: string[];
	} | null>(null);
	const [notice, setNotice] = useState("");
	const [retryText, setRetryText] = useState("");
	const [budget, setBudget] = useState<Budget | null>(null);
	const [branches, setBranches] = useState<Branch[]>([]);
	const [branchId, setBranchId] = useState(conversation.id);
	const [exportPreview, setExportPreview] = useState<ExportPayload | null>(
		null,
	);
	const [vision, setVision] = useState<VisionCapabilities | null>(null);
	const [attachments, setAttachments] = useState<StagedImageInfo[]>([]);
	const [imageError, setImageError] = useState("");
	const run = useRef<Run | null>(null);
	const historyVersion = useRef(0);
	const transcript = useRef<HTMLElement>(null);
	const nearBottom = useRef(true);
	const id = conversation.id;

	const loadBranches = useCallback(async () => {
		try {
			const rows = await listBranches(temporary, id);
			setBranches(rows);
			setBranchId((prev) =>
				rows.some((row) => row.id === prev) ? prev : (rows[0]?.id ?? id),
			);
		} catch {
			// Ignore when host fixture does not implement branch commands.
		}
	}, [temporary, id]);

	const loadHistory = useCallback(async () => {
		const version = ++historyVersion.current;
		setLoading(true);
		setHistoryError(false);
		try {
			const rows: Message[] = [];
			let cursor = 0;
			const targetBranch = branchId !== id ? branchId : undefined;
			for (;;) {
				const page = await historyPage(temporary, id, cursor, targetBranch);
				if (version !== historyVersion.current) return;
				if (page.length > 64) throw new Error("Invalid history page");
				for (const row of page) {
					if (!Number.isSafeInteger(row.ordinal) || row.ordinal <= cursor)
						throw new Error("Invalid history ordinal");
					cursor = row.ordinal;
					rows.push(row);
				}
				if (page.length < 64) break;
			}
			setMessages(rows);
			setLive(null);
		} catch {
			if (version === historyVersion.current) setHistoryError(true);
		} finally {
			if (version === historyVersion.current) setLoading(false);
		}
	}, [temporary, id, branchId]);

	useEffect(() => {
		void loadBranches();
	}, [loadBranches]);

	useEffect(() => {
		if (phase !== "idle") return;
		let active = true;
		visionCapabilities().then(
			(caps) => {
				if (active) setVision(caps);
			},
			() => {},
		);
		return () => {
			active = false;
		};
	}, [phase]);

	useEffect(() => {
		void loadHistory();
		return () => {
			historyVersion.current++;
			const previous = run.current;
			run.current = null;
			if (previous?.id && !previous.terminal)
				void stopChat(previous.id).catch(() => {});
		};
	}, [loadHistory]);

	useEffect(() => {
		if (!live && messages.length === 0) return;
		const element = transcript.current;
		if (element && nearBottom.current) element.scrollTop = element.scrollHeight;
	}, [messages, live]);

	async function send(text: string) {
		if (run.current || loading || historyError || !text.trim()) return;
		const current: Run = { id: null, sequence: -1, terminal: false };
		run.current = current;
		setPhase("starting");
		setRetryText("");
		setNotice("");
		setBudget(null);
		setDraft(text);
		nearBottom.current = true;

		async function finish(outcome: string, error?: unknown) {
			current.terminal = true;
			setPhase("refreshing");
			if (outcome === "failed") {
				setRetryText(text);
				setDraft(text);
				setNotice(sendError(error));
			} else {
				setNotice(
					outcome === "cancelled" ? "Response stopped." : "Response complete.",
				);
			}
			await loadHistory();
			if (run.current !== current) return;
			run.current = null;
			setPhase("idle");
			refreshTitles();
		}

		function receive(event: ChatEvent) {
			if (run.current !== current) {
				// A conversation can close while its native startup is still pending.
				if (!current.id && !current.terminal && event.kind === "started") {
					current.id = event.runId;
					void stopChat(event.runId).catch(() => {});
				}
				return;
			}
			if (
				current.terminal ||
				!Number.isSafeInteger(event.sequence) ||
				event.sequence <= current.sequence
			)
				return;
			if (event.kind === "started") {
				if (current.id) return;
				current.id = event.runId;
				setLive({ input: text, output: "" });
				setDraft("");
				setPhase("streaming");
			} else {
				if (!current.id || current.id !== event.runId) return;
				switch (event.kind) {
					case "budget":
						setBudget(event);
						break;
					case "delta":
						setLive((part) =>
							part ? { ...part, output: part.output + event.text } : part,
						);
						break;
					case "citations":
						setLive((part) =>
							part
								? {
										...part,
										citations: event.citations,
										abstained: event.abstained,
										invalidCitationIds: event.invalidCitationIds,
									}
								: part,
						);
						if (event.abstained) {
							setNotice(
								"Insufficient project evidence found; response abstained.",
							);
						} else if (event.invalidCitationIds.length > 0) {
							setNotice(
								`Filtered unverified citation(s): ${event.invalidCitationIds.join(", ")}.`,
							);
						}
						break;
					case "terminal":
						void finish(event.outcome, event.error);
						break;
				}
			}
			current.sequence = event.sequence;
		}

		const imageIds = attachments.map((item) => item.attachmentId);
		try {
			await sendChat(
				temporary,
				id,
				text,
				receive,
				selectedProjectId,
				branchId !== id ? branchId : undefined,
				imageIds,
			);
			setAttachments([]);
		} catch (error) {
			if (run.current !== current || current.terminal) return;
			await finish("failed", error);
		}
	}

	const stop = useCallback(async () => {
		const current = run.current;
		if (!current?.id || current.terminal || phase !== "streaming") return;
		setPhase("stopping");
		try {
			await stopChat(current.id);
		} catch {
			if (run.current === current && !current.terminal) {
				setPhase("streaming");
				setNotice("Couldn't stop the response. Try Stop again.");
			}
		}
	}, [phase]);

	useEffect(() => {
		function keydown(event: KeyboardEvent) {
			if (
				event.key === "Escape" &&
				!event.isComposing &&
				phase === "streaming"
			) {
				event.preventDefault();
				void stop();
			}
		}
		window.addEventListener("keydown", keydown);
		return () => window.removeEventListener("keydown", keydown);
	}, [phase, stop]);

	const last = messages.at(-1);
	const previous = messages.at(-2);
	const retry =
		retryText ||
		(last?.role === "assistant" &&
		(last.state === "failed" || last.state === "interrupted") &&
		previous?.role === "user"
			? previous.content
			: "");
	const handleCreateBranch = useCallback(
		async (ancestorMessageId: string) => {
			if (phase !== "idle") return;
			try {
				const nextId = await createBranch(temporary, id, ancestorMessageId);
				await loadBranches();
				setBranchId(nextId);
				setNotice("Switched to new branch without modifying ancestor turns.");
			} catch {
				setNotice("Couldn't create a branch from that message.");
			}
		},
		[phase, temporary, id, loadBranches],
	);

	const handleDeleteBranch = useCallback(async () => {
		if (phase !== "idle" || branchId === id) return;
		try {
			await deleteBranch(temporary, id, branchId);
			setBranchId(id);
			await loadBranches();
			setNotice("Deleted branch.");
		} catch {
			setNotice("Couldn't delete the selected branch.");
		}
	}, [phase, branchId, id, temporary, loadBranches]);

	const handleExport = useCallback(
		async (format: "markdown" | "json") => {
			try {
				const payload = await exportBranch(temporary, id, branchId, format);
				setExportPreview(payload);
			} catch {
				setNotice("Couldn't export conversation.");
			}
		},
		[temporary, id, branchId],
	);

	const busy = phase !== "idle";
	const status =
		phase === "starting"
			? "Starting response…"
			: phase === "stopping"
				? "Stopping response…"
				: phase === "streaming"
					? "Generating response…"
					: "";
	return (
		<section className="conversation" aria-label="Selected conversation">
			<h3>{conversation.title || "New conversation"}</h3>
			<div className="conversation-tools">
				{branches.length > 0 && (
					<>
						<label htmlFor="branch-select">Branch</label>
						<select
							id="branch-select"
							value={branchId}
							disabled={busy}
							onChange={(event) => {
								setBranchId(event.target.value);
								setExportPreview(null);
							}}
						>
							{branches.map((branch, index) => (
								<option key={branch.id} value={branch.id}>
									{branch.isRoot
										? "Main branch"
										: `Branch ${index} (from #${branch.ancestorOrdinal ?? "?"})`}
								</option>
							))}
						</select>
						{branchId !== id && (
							<button
								type="button"
								disabled={busy}
								onClick={handleDeleteBranch}
							>
								Delete branch
							</button>
						)}
					</>
				)}
				<button
					type="button"
					disabled={busy || loading || historyError}
					onClick={() => void handleExport("markdown")}
				>
					Export Markdown
				</button>
				<button
					type="button"
					disabled={busy || loading || historyError}
					onClick={() => void handleExport("json")}
				>
					Export JSON
				</button>
			</div>
			{exportPreview && (
				<section aria-label="Plaintext export preview">
					<p role="alert">{exportPreview.warning}</p>
					<textarea
						aria-label="Plaintext export content"
						readOnly
						rows={6}
						value={exportPreview.content}
					/>
					<button type="button" onClick={() => setExportPreview(null)}>
						Close export
					</button>
				</section>
			)}
			<section
				className="transcript"
				ref={transcript}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: Allow keyboard scrolling inside the transcript.
				tabIndex={0}
				aria-label="Messages"
				onScroll={(event) => {
					const box = event.currentTarget;
					nearBottom.current =
						box.scrollHeight - box.clientHeight - box.scrollTop <= 48;
				}}
			>
				{messages.map((message) => (
					<article
						className="message"
						id={`message-${message.ordinal}`}
						key={message.ordinal}
					>
						<strong>{message.role === "user" ? "You" : "Qevu"}</strong>
						{message.state && message.state !== "completed" && (
							<span className="message-state"> · {message.state}</span>
						)}
						{message.role === "assistant" ? (
							<>
								<AssistantText text={message.content} />
								<CitationLinks
									citations={message.citations}
									onOpenCitation={onOpenCitation}
								/>
							</>
						) : (
							<p>{message.content}</p>
						)}
						{message.id && message.state !== "running" && !busy && (
							<button
								type="button"
								onClick={() => {
									if (message.id) void handleCreateBranch(message.id);
								}}
							>
								Branch from message
							</button>
						)}
					</article>
				))}
				{live && (
					<>
						<article className="message">
							<strong>You</strong>
							<p>{live.input}</p>
						</article>
						<article className="message">
							<strong>Qevu</strong>
							<AssistantText text={live.output} streaming />
							<CitationLinks
								citations={live.citations}
								onOpenCitation={onOpenCitation}
							/>
						</article>
					</>
				)}
				{!messages.length && !live && !historyError && (
					<p>{loading ? "Loading messages…" : "No messages yet."}</p>
				)}
			</section>
			{historyError && (
				<div role="alert">
					Couldn’t read the conversation history.{" "}
					<button type="button" onClick={loadHistory}>
						Reload history
					</button>
				</div>
			)}
			{budget && (
				<p className="budget">
					{budget.promptTokens} prompt tokens · {budget.outputReserve} reserved
					for output · {budget.safetyMargin} safety margin ·{" "}
					{budget.contextTokens} context tokens
					{budget.omittedTurns > 0 && (
						<>
							<br />
							Earlier turns omitted from this prompt: {budget.omittedTurns}.
						</>
					)}
				</p>
			)}
			{selectedProjectName && (
				<p className="grounded-banner">
					Grounded in project: {selectedProjectName}
				</p>
			)}
			<form
				className="composer"
				onSubmit={(event) => {
					event.preventDefault();
					void send(draft);
				}}
			>
				<label htmlFor="chat-message">Message</label>
				<textarea
					id="chat-message"
					rows={3}
					value={draft}
					readOnly={busy}
					aria-describedby="chat-shortcuts"
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={(event) => {
						if (
							event.key === "Enter" &&
							!event.shiftKey &&
							!event.nativeEvent.isComposing &&
							event.nativeEvent.keyCode !== 229
						) {
							event.preventDefault();
							void send(draft);
						}
					}}
				/>
				<small id="chat-shortcuts">
					Enter to send · Shift+Enter for a new line · Escape to stop
				</small>
				<ImageAttachmentBar
					capabilities={vision}
					attachments={attachments}
					disabled={busy || loading || historyError}
					error={imageError}
					onAttach={async () => {
						setImageError("");
						try {
							const picked = await pickAndPrepareImage();
							if (picked) {
								setAttachments((prev) => [...prev.slice(-3), picked]);
							}
						} catch (err) {
							setImageError(
								err instanceof Error
									? err.message
									: typeof err === "string"
										? err
										: "Couldn’t attach PNG image.",
							);
						}
					}}
					onRemove={(attachmentId) => {
						setAttachments((prev) =>
							prev.filter((item) => item.attachmentId !== attachmentId),
						);
						void discardPreparedImage(attachmentId).catch(() => {});
					}}
				/>
				<div className="chat-actions">
					<button
						type="submit"
						disabled={busy || loading || historyError || !draft.trim()}
					>
						Send
					</button>
					{busy && (
						<button
							type="button"
							disabled={phase !== "streaming"}
							onClick={stop}
						>
							Stop
						</button>
					)}
					{!busy && retry && (!draft || draft === retry) && (
						<button
							type="button"
							disabled={loading || historyError}
							onClick={() => send(retry)}
						>
							Retry message
						</button>
					)}
				</div>
			</form>
			<p role="status">{[status, notice].filter(Boolean).join(" ")}</p>
			{!temporary && <PersonalMemory conversationId={id} messages={messages} />}
		</section>
	);
}

function Conversations({
	temporary,
	selectedProjectId,
	selectedProjectName,
	onOpenCitation,
}: {
	temporary: boolean;
	selectedProjectId: string | null;
	selectedProjectName: string | null;
	onOpenCitation?: (citation: VerifiedCitation) => void;
}) {
	const [items, setItems] = useState<Conversation[]>([]);
	const [selected, setSelected] = useState<string | null>(null);
	const [error, setError] = useState("");
	const [loading, setLoading] = useState(true);
	const [creating, setCreating] = useState(false);
	const [sidebarOpen, setSidebarOpen] = useState(true);
	const creatingRef = useRef(false);
	const mounted = useRef(false);
	const request = useRef(0);
	const searchSelection = useRef<Conversation | null>(null);

	const refresh = useCallback(async () => {
		const version = ++request.current;
		setLoading(true);
		setError("");
		try {
			const result = await listChats(temporary);
			if (request.current !== version) return;
			const match = searchSelection.current;
			const rows =
				match && !result.some((row) => row.id === match.id)
					? [match, ...result]
					: result;
			setItems(rows);
			setSelected((id) =>
				rows.some((row) => row.id === id) ? id : (result[0]?.id ?? null),
			);
		} catch {
			if (request.current === version) setError("Couldn't list conversations.");
		} finally {
			if (request.current === version) setLoading(false);
		}
	}, [temporary]);

	useEffect(() => {
		mounted.current = true;
		void refresh();
		return () => {
			mounted.current = false;
			request.current++;
		};
	}, [refresh]);

	const create = useCallback(async () => {
		if (creatingRef.current || loading) return;
		creatingRef.current = true;
		setCreating(true);
		setError("");
		try {
			const id = await newChat(temporary);
			if (!mounted.current) return;
			request.current++;
			setLoading(false);
			setItems((rows) => [
				{ id, title: "New conversation" },
				...rows.filter((row) => row.id !== id),
			]);
			searchSelection.current = null;
			setSelected(id);
		} catch {
			if (mounted.current)
				setError("Couldn't create a conversation. Try New conversation again.");
		} finally {
			creatingRef.current = false;
			if (mounted.current) setCreating(false);
		}
	}, [temporary, loading]);

	useEffect(() => {
		function shortcut(event: KeyboardEvent) {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
				event.preventDefault();
				const search = document.getElementById("conversation-search");
				if (search) {
					search.focus();
				} else {
					setSidebarOpen(true);
					requestAnimationFrame(() =>
						document.getElementById("conversation-search")?.focus(),
					);
				}
				return;
			}
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "n") {
				event.preventDefault();
				if (!event.repeat) void create();
			}
		}
		window.addEventListener("keydown", shortcut);
		return () => window.removeEventListener("keydown", shortcut);
	}, [create]);

	const conversation = items.find((row) => row.id === selected);
	return (
		<div
			className={
				sidebarOpen ? "chat-layout" : "chat-layout chat-layout-collapsed"
			}
		>
			<div className="chat-toolbar">
				<button
					type="button"
					aria-expanded={sidebarOpen}
					aria-controls="chat-sidebar-panel"
					onClick={() => setSidebarOpen((open) => !open)}
				>
					{sidebarOpen ? "Hide sidebar" : "Show sidebar"}
				</button>
			</div>
			{sidebarOpen && (
				<aside
					id="chat-sidebar-panel"
					className="chat-sidebar"
					aria-label="Conversation history"
				>
					<h3>
						{temporary ? "Temporary conversations" : "Saved conversations"}
					</h3>
					<button type="button" disabled={creating || loading} onClick={create}>
						New conversation
					</button>
					<ConversationSearch
						temporary={temporary}
						onSelect={(id, title) => {
							const row = { id, title };
							searchSelection.current = row;
							setItems((items) =>
								items.some((item) => item.id === id) ? items : [row, ...items],
							);
							setSelected(id);
						}}
					/>
					{loading && <p role="status">Loading conversations…</p>}
					{error && (
						<p role="alert">
							{error}{" "}
							<button type="button" onClick={refresh}>
								Reload list
							</button>
						</p>
					)}
					<ul>
						{items.map((row) => (
							<li key={row.id}>
								<button
									type="button"
									aria-current={row.id === selected ? "true" : undefined}
									onClick={() => {
										searchSelection.current = row;
										setSelected(row.id);
									}}
								>
									{row.title || "New conversation"}
								</button>
							</li>
						))}
					</ul>
				</aside>
			)}
			{conversation ? (
				<ConversationView
					key={conversation.id}
					temporary={temporary}
					conversation={conversation}
					refreshTitles={refresh}
					selectedProjectId={selectedProjectId}
					selectedProjectName={selectedProjectName}
					onOpenCitation={onOpenCitation}
				/>
			) : (
				!loading && !error && <p>Start a new conversation to send a message.</p>
			)}
		</div>
	);
}

export function Chat({
	selectedProjectId = null,
	selectedProjectName = null,
	onOpenCitation,
}: {
	selectedProjectId?: string | null;
	selectedProjectName?: string | null;
	onOpenCitation?: (citation: VerifiedCitation) => void;
} = {}) {
	const [temporary, setTemporary] = useState(false);
	return (
		<section className="chat" aria-labelledby="chat-heading">
			<div className="chat-heading">
				<h2 id="chat-heading">Chat</h2>
				<label>
					<input
						type="checkbox"
						checked={temporary}
						onChange={(event) => setTemporary(event.target.checked)}
					/>{" "}
					Temporary mode
				</label>
			</div>
			{temporary && (
				<p>Temporary conversations are kept only for this session.</p>
			)}
			<Conversations
				key={String(temporary)}
				temporary={temporary}
				selectedProjectId={selectedProjectId}
				selectedProjectName={selectedProjectName}
				onOpenCitation={onOpenCitation}
			/>
		</section>
	);
}

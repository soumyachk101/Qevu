/**
 * [INPUT]: Native chat and search provide scoped histories, run events and search matches.
 * [OUTPUT]: Composer-first chat, searchable history, a Markdown transcript and local tools.
 * [POS]: Each conversation view owns its draft and retires its channel when the selection changes.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { WorkspaceIntro, WorkspaceMark } from "./WorkspaceIntro";
import "./chat-workspace.css";
import {
	type CSSProperties,
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { AudioLinesIcon, type AudioLinesIconHandle } from "./AudioLinesIcon";
import { ConversationSearch } from "./ConversationSearch";
import { ImageAttachmentBar } from "./ImageAttachmentBar";
import {
	type Branch,
	createBranch,
	deleteBranch,
	type ExportPayload,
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
import {
	discardPreparedImage,
	pickAndPrepareImage,
	type StagedImageInfo,
	type VisionCapabilities,
	visionCapabilities,
} from "./lib/ipc/media";
import {
	cancelVoiceRecording,
	getVoiceCapabilities,
	getVoiceLiveStatus,
	startVoiceRecording,
	stopVoiceRecording,
} from "./lib/ipc/voice";
import { PersonalMemory } from "./PersonalMemory";
import type { SettingsSection } from "./SettingsPage";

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
	if (streaming && !text) {
		return (
			<div
				className="typing-dots"
				role="status"
				aria-label="Generating response"
			>
				<span className="typing-dot" />
				<span className="typing-dot" />
				<span className="typing-dot" />
			</div>
		);
	}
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

function summarizeTurnPreview(content: string): string {
	const normalized = content.replace(/\s+/g, " ").trim();
	if (!normalized) return "Prompt";
	return normalized.length > 56 ? `${normalized.slice(0, 55)}…` : normalized;
}

type FirstTurn = { text: string; attachments: StagedImageInfo[] };

const blankConversation: Conversation = { id: "", title: "" };
const narrowChat = () =>
	window.matchMedia?.("(max-width: 45rem)").matches ?? false;

function ChatGlyph({
	name,
}: {
	name:
		| "new"
		| "ideas"
		| "compare"
		| "notes"
		| "copy"
		| "branch"
		| "check"
		| "menu"
		| "close";
}) {
	const paths = {
		new: "M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6M11 13l1-4 7-7 3 3-7 7-4 1Z",
		ideas:
			"M8.5 15.5c0-2.2-3-3.2-3-7A6.5 6.5 0 0 1 18.5 8.5c0 3.8-3 4.8-3 7M9 17h6m-5 3h4",
		compare: "M5 7h14l-3-3m3 13H5l3 3M19 7l-3 3M5 17l3-3",
		notes: "M10 6h10m-10 6h10m-10 6h10M3 6l1 1 2-3m-3 8 1 1 2-3m-3 8 1 1 2-3",
		copy: "M8.5 8.5h12v12h-12zM15 5.5V3.5h-12v12h2",
		branch:
			"M7 6v11m0-3c0-5 10-1 10-7M7 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4M7 17a2 2 0 1 0 0 4 2 2 0 0 0 0-4m10-14a2 2 0 1 0 0 4 2 2 0 0 0 0-4",
		check: "m4 12 5 5L20 6",
		menu: "M5 12h.01M12 12h.01M19 12h.01",
		close: "m6 6 12 12M6 18 18 6",
	};
	return (
		<svg
			width="18"
			height="18"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={name === "menu" ? "3.5" : "1.65"}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d={paths[name]} />
		</svg>
	);
}

function ConversationView({
	firstTurn,
	onStart,
	temporary,
	conversation,
	active,
	refreshTitles,
	selectedProjectId,
	selectedProjectName,
	needsModelSetup,
	onOpenSettings,
	onOpenCitation,
}: {
	firstTurn?: FirstTurn;
	onStart?: (turn: FirstTurn) => Promise<void>;
	temporary: boolean;
	conversation: Conversation;
	active: boolean;
	refreshTitles: () => void;
	selectedProjectId: string | null;
	selectedProjectName: string | null;
	needsModelSetup?: boolean;
	onOpenSettings?: (section?: SettingsSection) => void;
	onOpenCitation?: (citation: VerifiedCitation) => void;
}) {
	const [messages, setMessages] = useState<Message[]>([]);
	const [loading, setLoading] = useState(Boolean(conversation.id));
	const [historyError, setHistoryError] = useState(false);
	const [draft, setDraft] = useState(firstTurn?.text ?? "");
	const queuedTurn = useRef(firstTurn);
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
	const [attachments, setAttachments] = useState<StagedImageInfo[]>(
		firstTurn?.attachments ?? [],
	);
	const [imageError, setImageError] = useState("");
	const run = useRef<Run | null>(null);
	const historyVersion = useRef(0);
	const transcript = useRef<HTMLElement>(null);
	const timelineRef = useRef<HTMLElement>(null);
	const composerInput = useRef<HTMLTextAreaElement>(null);
	const nearBottom = useRef(true);
	const [showScrollBottom, setShowScrollBottom] = useState(false);
	const [activeTurnOrdinal, setActiveTurnOrdinal] = useState<number | null>(
		null,
	);
	const [hoveredDot, setHoveredDot] = useState<{
		preview: string;
		top: number;
	} | null>(null);
	const [copiedOrdinal, setCopiedOrdinal] = useState<number | null>(null);
	const [voiceRecording, setVoiceRecording] = useState(false);
	const [voiceStarting, setVoiceStarting] = useState(false);
	const [voiceLevel, setVoiceLevel] = useState(0);
	const [voicePartial, setVoicePartial] = useState("");
	const [voiceError, setVoiceError] = useState("");
	const voiceIconRef = useRef<AudioLinesIconHandle>(null);
	const voiceActiveRef = useRef(false);
	voiceActiveRef.current = voiceRecording;
	const id = conversation.id;

	useEffect(() => {
		return () => {
			if (voiceActiveRef.current) {
				void cancelVoiceRecording().catch(() => {});
			}
		};
	}, []);

	useEffect(() => {
		if (!voiceRecording) return;
		let cancelled = false;
		const timer = window.setInterval(() => {
			void getVoiceLiveStatus()
				.then((liveState) => {
					if (cancelled) return;
					setVoiceLevel(liveState.level);
					if (liveState.partialTranscript) {
						setVoicePartial(liveState.partialTranscript);
					}
					if (!liveState.recording && liveState.error) {
						setVoiceRecording(false);
						setVoiceLevel(0);
						setVoiceError(liveState.error);
					}
				})
				.catch(() => {});
		}, 120);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [voiceRecording]);

	const cancelAudioMode = useCallback(async () => {
		setVoiceRecording(false);
		setVoiceStarting(false);
		setVoiceLevel(0);
		setVoicePartial("");
		setVoiceError("");
		await cancelVoiceRecording().catch(() => {});
	}, []);

	async function toggleAudioMode() {
		setNotice("");
		setVoiceError("");
		if (voiceStarting) return;
		if (voiceRecording) {
			try {
				const text = await stopVoiceRecording();
				const spoken = text.trim() || voicePartial.trim();
				setVoiceRecording(false);
				setVoiceLevel(0);
				setVoicePartial("");
				if (spoken) {
					setDraft((prev) => (prev.trim() ? `${prev} ${spoken}` : spoken));
					composerInput.current?.focus();
				}
			} catch (err) {
				setVoiceRecording(false);
				setVoiceLevel(0);
				setVoicePartial("");
				setVoiceError(
					typeof err === "string"
						? err
						: err instanceof Error
							? err.message
							: "Couldn’t transcribe offline audio.",
				);
			}
			return;
		}
		setVoiceStarting(true);
		setVoicePartial("");
		setVoiceLevel(0);
		try {
			const caps = await getVoiceCapabilities();
			if (!caps.sttAvailable) {
				setVoiceError(
					caps.reason || "On-device voice dictation is unavailable.",
				);
				return;
			}
			await startVoiceRecording();
			setVoiceRecording(true);
		} catch (err) {
			setVoiceError(
				typeof err === "string"
					? err
					: err instanceof Error
						? err.message
						: "Offline voice input unavailable.",
			);
		} finally {
			setVoiceStarting(false);
		}
	}

	const loadBranches = useCallback(async () => {
		if (!id) return;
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
		if (!id) return;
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
		if (phase !== "idle" || !active) return;
		let mounted = true;
		const refreshVision = () => {
			visionCapabilities().then(
				(caps) => {
					if (mounted) setVision(caps);
				},
				() => {},
			);
		};
		refreshVision();
		window.addEventListener("focus", refreshVision);
		return () => {
			mounted = false;
			window.removeEventListener("focus", refreshVision);
		};
	}, [phase, active]);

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
		if (element && nearBottom.current) {
			element.scrollTop = element.scrollHeight;
			setActiveTurnOrdinal(null);
		}
	}, [messages, live]);

	const timelineTurns = messages.filter((message) => message.role === "user");
	const showTimeline = timelineTurns.length >= 2;
	const resolvedActiveOrdinal =
		activeTurnOrdinal !== null &&
		timelineTurns.some((turn) => turn.ordinal === activeTurnOrdinal)
			? activeTurnOrdinal
			: (timelineTurns[timelineTurns.length - 1]?.ordinal ?? null);

	function openDotPreview(target: HTMLButtonElement, preview: string) {
		const nav = timelineRef.current;
		const top =
			target.offsetTop - (nav?.scrollTop ?? 0) + target.offsetHeight / 2;
		setHoveredDot({ preview, top });
	}

	async function send(text: string) {
		if (run.current || loading || historyError || !text.trim() || !active)
			return;
		if (!id) {
			if (!onStart || phase !== "idle") return;
			setPhase("starting");
			try {
				await onStart({ text, attachments });
			} finally {
				setPhase("idle");
			}
			return;
		}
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

	// Replay only the submit gesture that created this conversation, after its
	// native history is ready. Switching to another chat never replays a draft.
	useEffect(() => {
		if (!active || !queuedTurn.current || loading || historyError || !id)
			return;
		const next = queuedTurn.current;
		queuedTurn.current = undefined;
		void send(next.text);
	});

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
			if (!active || event.key !== "Escape" || event.isComposing) return;
			if (voiceRecording) {
				event.preventDefault();
				void cancelAudioMode();
				return;
			}
			if (phase === "streaming") {
				event.preventDefault();
				void stop();
			}
		}
		window.addEventListener("keydown", keydown);
		return () => window.removeEventListener("keydown", keydown);
	}, [active, phase, stop, voiceRecording, cancelAudioMode]);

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
	const hasMessages = messages.length > 0 || Boolean(live);
	const showConversationTools =
		hasMessages || branches.length > 1 || Boolean(exportPreview);
	return (
		<section
			className={
				hasMessages || historyError
					? "conversation"
					: "conversation conversation-idle"
			}
			aria-label="Selected conversation"
		>
			<div
				className={
					showConversationTools || selectedProjectName
						? "conversation-header"
						: "conversation-header sr-only"
				}
			>
				<div className="conversation-title-group">
					<h3>{conversation.title || "New conversation"}</h3>
					{selectedProjectName && (
						<p className="grounded-banner">
							Grounded in project: {selectedProjectName}
						</p>
					)}
				</div>
				{showConversationTools && (
					<details
						className="thread-options"
						onBlur={(event) => {
							if (!event.currentTarget.contains(event.relatedTarget))
								event.currentTarget.open = false;
						}}
						onKeyDown={(event) => {
							if (event.key === "Escape" && event.currentTarget.open) {
								event.stopPropagation();
								event.currentTarget.open = false;
								event.currentTarget.querySelector("summary")?.focus();
							}
						}}
					>
						<summary
							aria-label="Conversation options"
							title="Conversation options"
						>
							<ChatGlyph name="menu" />
						</summary>
						<div className="conversation-tools">
							{branches.length > 1 && (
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
					</details>
				)}
			</div>
			{exportPreview && (
				<section
					className="export-preview-drawer"
					aria-label="Plaintext export preview"
				>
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
			<div className="transcript-stage">
				<section
					className={
						!messages.length && !live && !historyError
							? "transcript transcript-empty"
							: showTimeline
								? "transcript transcript-has-timeline"
								: "transcript"
					}
					ref={transcript}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: Allow keyboard scrolling inside the transcript.
					tabIndex={0}
					aria-label="Messages"
					onScroll={(event) => {
						const box = event.currentTarget;
						const atBottom =
							box.scrollHeight - box.clientHeight - box.scrollTop <= 48;
						nearBottom.current = atBottom;
						setShowScrollBottom(
							!atBottom && box.scrollHeight > box.clientHeight + 48,
						);
						if (showTimeline && box.scrollHeight > box.clientHeight + 16) {
							if (atBottom) {
								const latestOrdinal =
									timelineTurns[timelineTurns.length - 1]?.ordinal ?? null;
								setActiveTurnOrdinal((prev) =>
									prev === latestOrdinal ? prev : latestOrdinal,
								);
							} else {
								const threshold =
									box.getBoundingClientRect().top + box.clientHeight * 0.35;
								let current = timelineTurns[0]?.ordinal ?? null;
								for (const turn of timelineTurns) {
									const target = document.getElementById(
										`message-${turn.ordinal}`,
									);
									if (
										target &&
										target.getBoundingClientRect().top <= threshold
									) {
										current = turn.ordinal;
									}
								}
								setActiveTurnOrdinal((prev) =>
									prev === current ? prev : current,
								);
							}
						}
					}}
				>
					<div className="transcript-inner">
						{messages.map((message) => (
							<article
								className={`message message-${message.role}`}
								id={`message-${message.ordinal}`}
								key={message.ordinal}
							>
								<div className="message-header">
									{message.role === "assistant" && (
										<svg
											className="assistant-sparkle"
											width="18"
											height="18"
											viewBox="0 0 24 24"
											fill="currentColor"
											aria-hidden="true"
										>
											<path d="M12 2L14.4 9.6L22 12L14.4 14.4L12 22L9.6 14.4L2 12L9.6 9.6L12 2Z" />
										</svg>
									)}
									<strong>{message.role === "user" ? "You" : "Qevu"}</strong>
									{message.state && message.state !== "completed" && (
										<span className="message-state"> · {message.state}</span>
									)}
								</div>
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
								<div className="message-actions">
									{message.role === "assistant" && (
										<button
											type="button"
											title={
												copiedOrdinal === message.ordinal
													? "Copied"
													: "Copy reply"
											}
											onClick={() => {
												void navigator.clipboard
													?.writeText(message.content)
													.then(() => {
														setCopiedOrdinal(message.ordinal);
													})
													.catch(() => {});
											}}
										>
											<ChatGlyph
												name={
													copiedOrdinal === message.ordinal ? "check" : "copy"
												}
											/>
											<span className="sr-only">
												{copiedOrdinal === message.ordinal
													? "Copied"
													: "Copy reply"}
											</span>
										</button>
									)}
									{message.id && message.state !== "running" && !busy && (
										<button
											type="button"
											title="Branch from message"
											onClick={() => {
												if (message.id) void handleCreateBranch(message.id);
											}}
										>
											<ChatGlyph name="branch" />
											<span className="sr-only">Branch from message</span>
										</button>
									)}
								</div>
							</article>
						))}
						{live && (
							<>
								<article className="message message-user">
									<div className="message-header">
										<strong>You</strong>
									</div>
									<p>{live.input}</p>
								</article>
								<article className="message message-assistant is-streaming">
									<div className="message-header">
										<svg
											className="assistant-sparkle is-thinking"
											width="18"
											height="18"
											viewBox="0 0 24 24"
											fill="currentColor"
											aria-hidden="true"
										>
											<path d="M12 2L14.4 9.6L22 12L14.4 14.4L12 22L9.6 14.4L2 12L9.6 9.6L12 2Z" />
										</svg>
										<strong>Qevu</strong>
										<span className="message-state"> · generating</span>
									</div>
									<AssistantText text={live.output} streaming />
									<CitationLinks
										citations={live.citations}
										onOpenCitation={onOpenCitation}
									/>
								</article>
							</>
						)}
						{loading && !hasMessages && (
							<p role="status" className="chat-status-line">
								Loading messages…
							</p>
						)}
						{historyError && (
							<div role="alert">
								Couldn’t read the conversation history.{" "}
								<button type="button" onClick={loadHistory}>
									Reload history
								</button>
							</div>
						)}
					</div>
				</section>
				{showTimeline && (
					<aside className="timeline-shell" aria-label="Conversation turns">
						<nav
							className="timeline-rail"
							ref={timelineRef}
							aria-label="Conversation timeline"
						>
							{timelineTurns.map((turn, index) => {
								const preview = summarizeTurnPreview(turn.content);
								const isActive = turn.ordinal === resolvedActiveOrdinal;
								return (
									<button
										key={turn.ordinal}
										type="button"
										className={
											isActive
												? "timeline-dot-btn is-active"
												: "timeline-dot-btn"
										}
										aria-label={`Jump to prompt ${index + 1}: ${preview}`}
										aria-current={isActive ? "step" : undefined}
										onMouseEnter={(event) =>
											openDotPreview(event.currentTarget, preview)
										}
										onMouseLeave={() => setHoveredDot(null)}
										onFocus={(event) =>
											openDotPreview(event.currentTarget, preview)
										}
										onBlur={() => setHoveredDot(null)}
										onClick={() => {
											setActiveTurnOrdinal(turn.ordinal);
											document
												.getElementById(`message-${turn.ordinal}`)
												?.scrollIntoView?.({
													behavior: "smooth",
													block: "start",
												});
										}}
									>
										<span className="timeline-dot" aria-hidden="true" />
									</button>
								);
							})}
						</nav>
						{hoveredDot && (
							<div
								className="timeline-tooltip"
								style={{ top: `${hoveredDot.top}px` }}
								aria-hidden="true"
							>
								<span className="timeline-tooltip-text">
									{hoveredDot.preview}
								</span>
							</div>
						)}
					</aside>
				)}
				{showScrollBottom && (
					<button
						type="button"
						className="scroll-to-bottom"
						onClick={() => {
							const box = transcript.current;
							if (!box) return;
							box.scrollTop = box.scrollHeight;
							nearBottom.current = true;
							setShowScrollBottom(false);
						}}
					>
						Scroll to latest
					</button>
				)}
			</div>
			<div
				className={
					!messages.length && !live && !historyError
						? "composer-dock composer-dock-idle"
						: "composer-dock"
				}
			>
				{!hasMessages && !loading && !historyError && (
					<WorkspaceIntro temporary={temporary} />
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
						ref={composerInput}
						id="chat-message"
						rows={2}
						placeholder="Message Qevu…"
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
					{voiceStarting && (
						<div className="voice-live-bar is-starting" role="status">
							<div className="voice-live-left">
								<span className="voice-live-dot" aria-hidden="true" />
								<span className="voice-live-text">
									Starting on-device microphone…
								</span>
							</div>
						</div>
					)}
					{voiceRecording && (
						<div className="voice-live-bar" role="status" aria-live="polite">
							<div className="voice-live-left">
								<span className="voice-live-dot" aria-hidden="true" />
								<div
									className="voice-eq-bars"
									style={
										{
											"--voice-level": `${Math.max(14, voiceLevel)}%`,
										} as CSSProperties
									}
									aria-hidden="true"
								>
									<span className="voice-eq-bar" />
									<span className="voice-eq-bar" />
									<span className="voice-eq-bar" />
									<span className="voice-eq-bar" />
									<span className="voice-eq-bar" />
								</div>
								<span className="voice-live-text">
									{voicePartial || "Listening on device…"}
								</span>
							</div>
							<div className="voice-live-actions">
								<button
									type="button"
									className="voice-cancel-btn"
									onClick={() => void cancelAudioMode()}
								>
									Cancel
								</button>
								<button
									type="button"
									className="voice-done-btn"
									onClick={() => void toggleAudioMode()}
								>
									Done
								</button>
							</div>
						</div>
					)}
					{voiceError && !voiceRecording && (
						<div className="voice-error-bar" role="alert">
							<span>{voiceError}</span>
							<div className="voice-live-actions">
								{onOpenSettings && (
									<button
										type="button"
										className="voice-cancel-btn"
										onClick={() => onOpenSettings("voice")}
									>
										Voice settings
									</button>
								)}
								<button
									type="button"
									className="voice-cancel-btn"
									aria-label="Dismiss voice notice"
									onClick={() => setVoiceError("")}
								>
									Dismiss
								</button>
							</div>
						</div>
					)}
					<div className="composer-footer">
						<small id="chat-shortcuts" className="sr-only">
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
							onOpenSetup={
								onOpenSettings ? () => onOpenSettings("models") : undefined
							}
						/>
						<div className="chat-actions">
							{!busy && retry && (!draft || draft === retry) && (
								<button
									type="button"
									disabled={loading || historyError}
									onClick={() => send(retry)}
								>
									Retry message
								</button>
							)}
							{busy && (
								<button
									type="button"
									disabled={phase !== "streaming"}
									onClick={stop}
								>
									Stop
								</button>
							)}
							<button
								type="button"
								className={
									voiceRecording
										? "voice-mode-btn is-recording"
										: "voice-mode-btn"
								}
								aria-label={
									voiceRecording ? "Stop audio recording" : "Audio mode"
								}
								aria-pressed={voiceRecording}
								title={
									voiceRecording
										? "Finish dictation and insert into prompt"
										: "Start on-device voice dictation"
								}
								disabled={busy || loading || historyError || voiceStarting}
								onMouseEnter={() => voiceIconRef.current?.startAnimation()}
								onMouseLeave={() => voiceIconRef.current?.stopAnimation()}
								onClick={() => void toggleAudioMode()}
							>
								<AudioLinesIcon
									ref={voiceIconRef}
									size={18}
									active={voiceRecording}
								/>
							</button>
							<button
								type="submit"
								disabled={busy || loading || historyError || !draft.trim()}
							>
								<svg
									width="16"
									height="16"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth="2.35"
									strokeLinecap="round"
									strokeLinejoin="round"
									aria-hidden="true"
								>
									<path d="M12 19V5" />
									<path d="m5 12 7-7 7 7" />
								</svg>
								<span className="sr-only">Send</span>
							</button>
						</div>
					</div>
				</form>
				{!hasMessages && !loading && !historyError && (
					<div className="composer-suggestions">
						{needsModelSetup && onOpenSettings ? (
							<button
								type="button"
								className="model-setup-link"
								onClick={() => onOpenSettings("models")}
							>
								Set up a local model <span aria-hidden="true">→</span>
							</button>
						) : (
							<section className="prompt-chips" aria-label="Prompt starters">
								{(
									[
										["ideas", "Brainstorm an idea"],
										["compare", "Compare options"],
										["notes", "Organize notes"],
									] as const
								).map(([icon, prompt]) => (
									<button
										key={icon}
										type="button"
										className="starter-prompt-btn"
										disabled={busy}
										onClick={() => {
											setDraft(prompt);
											composerInput.current?.focus();
										}}
									>
										<ChatGlyph name={icon} />
										{prompt}
									</button>
								))}
							</section>
						)}
					</div>
				)}
				{(status || notice || budget) && (
					<div className="composer-meta">
						<p role="status">{[status, notice].filter(Boolean).join(" ")}</p>
						{budget && (
							<p
								className="budget"
								title={`${budget.promptTokens} prompt tokens · ${budget.outputReserve} reserved · ${budget.contextTokens} max context`}
							>
								Context: {budget.promptTokens} / {budget.contextTokens}
								<span className="sr-only">
									{" "}
									({budget.promptTokens} prompt tokens · {budget.outputReserve}{" "}
									reserved for output · {budget.safetyMargin} safety margin ·{" "}
									{budget.contextTokens} context tokens)
								</span>
								{budget.omittedTurns > 0 && (
									<>
										{" · "}
										<span className="sr-only">
											Earlier turns omitted from this prompt:{" "}
											{budget.omittedTurns}.{" "}
										</span>
										{budget.omittedTurns} earlier omitted
									</>
								)}
							</p>
						)}
					</div>
				)}
				{!temporary && (messages.length > 0 || Boolean(live)) && (
					<PersonalMemory conversationId={id} messages={messages} />
				)}
			</div>
		</section>
	);
}

function Conversations({
	active,
	temporary,
	onToggleTemporary,
	sidebarOpen,
	onToggleSidebar,
	selectedProjectId,
	selectedProjectName,
	needsModelSetup,
	availableUpdate,
	updateBusy,
	onUpdateAndRestart,
	onOpenSettings,
	onOpenCitation,
}: {
	active: boolean;
	temporary: boolean;
	onToggleTemporary: (value: boolean) => void;
	sidebarOpen: boolean;
	onToggleSidebar: (open: boolean) => void;
	selectedProjectId: string | null;
	selectedProjectName: string | null;
	needsModelSetup: boolean;
	availableUpdate: string | null;
	updateBusy: boolean;
	onUpdateAndRestart?: () => void;
	onOpenSettings?: (section?: SettingsSection) => void;
	onOpenCitation?: (citation: VerifiedCitation) => void;
}) {
	const [items, setItems] = useState<Conversation[]>([]);
	const [selected, setSelected] = useState<string | null>(null);
	const [error, setError] = useState("");
	const [loading, setLoading] = useState(true);
	const [creating, setCreating] = useState(false);
	const creatingRef = useRef(false);
	const [listFailed, setListFailed] = useState(false);
	const pendingTurn = useRef<(FirstTurn & { id: string }) | null>(null);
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
			setListFailed(false);
			setItems(rows);
			setSelected((id) =>
				rows.some((row) => row.id === id) ? id : (result[0]?.id ?? null),
			);
		} catch {
			if (request.current === version) {
				setListFailed(true);
				setError("Couldn't list conversations.");
			}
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

	const create = useCallback(
		async (turn?: FirstTurn) => {
			if (creatingRef.current || loading) return;
			creatingRef.current = true;
			setCreating(true);
			setError("");
			try {
				const id = await newChat(temporary);
				if (!mounted.current) return;
				request.current++;
				pendingTurn.current = turn ? { ...turn, id } : null;
				setListFailed(false);
				setLoading(false);
				setItems((rows) => [
					{ id, title: "New conversation" },
					...rows.filter((row) => row.id !== id),
				]);
				searchSelection.current = null;
				setSelected(id);
				if (narrowChat()) onToggleSidebar(false);
			} catch {
				if (mounted.current)
					setError(
						"Couldn't create a conversation. Try New conversation again.",
					);
			} finally {
				creatingRef.current = false;
				if (mounted.current) setCreating(false);
			}
		},
		[temporary, loading, onToggleSidebar],
	);

	useEffect(() => {
		function shortcut(event: KeyboardEvent) {
			if (!active || event.isComposing) return;
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
				event.preventDefault();
				const search = document.getElementById("conversation-search");
				if (search) {
					search.focus();
				} else {
					onToggleSidebar(true);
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
	}, [active, create, onToggleSidebar]);

	const conversation = items.find((row) => row.id === selected);
	// The mounted view has captured its one-time first turn; don't retain it for a later visit.
	useEffect(() => {
		if (selected && pendingTurn.current?.id === selected)
			pendingTurn.current = null;
	}, [selected]);
	const listNotice = error ? (
		<p className="chat-status-line" role="alert">
			{error}{" "}
			{listFailed && (
				<button type="button" onClick={refresh}>
					Reload list
				</button>
			)}
		</p>
	) : loading && !conversation ? (
		<p className="chat-status-line" role="status">
			Loading conversations…
		</p>
	) : null;
	return (
		<div
			className={
				sidebarOpen ? "chat-layout" : "chat-layout chat-layout-collapsed"
			}
		>
			{sidebarOpen && (
				<aside
					id="chat-sidebar-panel"
					className="chat-sidebar"
					aria-label="Conversation history"
				>
					<div className="chat-sidebar-brand">
						<WorkspaceMark />
						<span className="brand-name">Qevu</span>
						<button
							type="button"
							className="mobile-sidebar-close"
							aria-label="Close history"
							onClick={() => onToggleSidebar(false)}
						>
							<ChatGlyph name="close" />
						</button>
					</div>
					<button
						type="button"
						className="new-chat-btn"
						disabled={creating || loading}
						onClick={() => void create()}
					>
						<ChatGlyph name="new" />
						New chat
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
							if (narrowChat()) onToggleSidebar(false);
						}}
					/>
					<div className="chat-sidebar-header">
						<h3>{temporary ? "Temporary conversations" : "Recent"}</h3>
					</div>
					{listNotice}
					{!loading && !error && items.length === 0 && (
						<p className="history-empty">No chats yet</p>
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
										if (narrowChat()) onToggleSidebar(false);
									}}
								>
									{row.title || "New conversation"}
								</button>
							</li>
						))}
					</ul>
					{onOpenSettings && (
						<div className="chat-sidebar-footer">
							<button
								type="button"
								className="sidebar-settings-btn"
								onClick={() =>
									onOpenSettings(
										availableUpdate
											? "updates"
											: needsModelSetup
												? "models"
												: "general",
									)
								}
							>
								<svg
									width="16"
									height="16"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth="2"
									strokeLinecap="round"
									strokeLinejoin="round"
									aria-hidden="true"
								>
									<circle cx="12" cy="12" r="3" />
									<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09c-.66 0-1.25.4-1.51 1z" />
								</svg>
								<span>Settings</span>
								{availableUpdate ? (
									<span className="sidebar-setup-badge">
										v{availableUpdate}
									</span>
								) : (
									needsModelSetup && (
										<span className="sidebar-setup-badge">Setup</span>
									)
								)}
							</button>
						</div>
					)}
				</aside>
			)}
			<div className="chat-main">
				<div className="chat-heading">
					<div className="chat-heading-left">
						<button
							type="button"
							className="sidebar-toggle-icon-btn"
							title={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
							aria-expanded={sidebarOpen}
							aria-controls="chat-sidebar-panel"
							onClick={() => onToggleSidebar(!sidebarOpen)}
						>
							<svg
								width="18"
								height="18"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.9"
								strokeLinecap="round"
								strokeLinejoin="round"
								aria-hidden="true"
							>
								<rect width="18" height="18" x="3" y="3" rx="2" />
								<path d="M9 3v18" />
							</svg>
							<span className="sr-only">
								{sidebarOpen ? "Hide sidebar" : "Show sidebar"}
							</span>
						</button>
						{!sidebarOpen && (
							<button
								type="button"
								className="collapsed-new-chat"
								aria-label="New chat"
								title="New chat"
								disabled={creating || loading}
								onClick={() => void create()}
							>
								<ChatGlyph name="new" />
							</button>
						)}
						<div className="chat-workspace-label">
							<span>Qevu</span>
							<span className="workspace-type">Local</span>
						</div>
						<h2 id="chat-heading" className="sr-only">
							Chat
						</h2>
					</div>
					<div className="chat-heading-right">
						{availableUpdate && onUpdateAndRestart && (
							<button
								type="button"
								className="header-update-btn"
								disabled={updateBusy}
								title={`Download, verify SHA-256, and restart into Qevu v${availableUpdate}`}
								onClick={onUpdateAndRestart}
							>
								<svg
									width="14"
									height="14"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth="2.2"
									strokeLinecap="round"
									strokeLinejoin="round"
									aria-hidden="true"
								>
									<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
									<path d="M3 3v5h5" />
									<path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
									<path d="M16 16h5v5" />
								</svg>
								<span>
									{updateBusy
										? "Updating…"
										: `Update & Restart · v${availableUpdate}`}
								</span>
							</button>
						)}
						<label>
							<input
								type="checkbox"
								checked={temporary}
								onChange={(event) => onToggleTemporary(event.target.checked)}
							/>{" "}
							<svg
								width="14"
								height="14"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="2"
								strokeLinecap="round"
								strokeLinejoin="round"
								aria-hidden="true"
							>
								<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
							</svg>
							Temporary mode
						</label>
						{!sidebarOpen && onOpenSettings && (
							<button
								type="button"
								className="header-settings-btn"
								onClick={() =>
									onOpenSettings(
										availableUpdate
											? "updates"
											: needsModelSetup
												? "models"
												: "general",
									)
								}
							>
								Settings
							</button>
						)}
					</div>
				</div>
				{!sidebarOpen && listNotice}
				{temporary && conversation && (
					<p className="chat-temp-banner">
						Temporary conversations are kept only for this session.
					</p>
				)}
				{(conversation || (!loading && !listFailed)) && (
					<ConversationView
						key={conversation?.id ?? "blank-workspace"}
						conversation={conversation ?? blankConversation}
						firstTurn={
							pendingTurn.current?.id === conversation?.id
								? (pendingTurn.current ?? undefined)
								: undefined
						}
						onStart={create}
						temporary={temporary}
						active={active}
						refreshTitles={refresh}
						selectedProjectId={selectedProjectId}
						selectedProjectName={selectedProjectName}
						needsModelSetup={needsModelSetup}
						onOpenSettings={onOpenSettings}
						onOpenCitation={onOpenCitation}
					/>
				)}
			</div>
		</div>
	);
}

export function Chat({
	active = true,
	selectedProjectId = null,
	selectedProjectName = null,
	needsModelSetup = false,
	availableUpdate = null,
	updateBusy = false,
	onUpdateAndRestart,
	onOpenSettings,
	onOpenCitation,
}: {
	active?: boolean;
	selectedProjectId?: string | null;
	selectedProjectName?: string | null;
	needsModelSetup?: boolean;
	availableUpdate?: string | null;
	updateBusy?: boolean;
	onUpdateAndRestart?: () => void;
	onOpenSettings?: (section?: SettingsSection) => void;
	onOpenCitation?: (citation: VerifiedCitation) => void;
} = {}) {
	const [temporary, setTemporary] = useState(false);
	const [sidebarOpen, setSidebarOpen] = useState(() => !narrowChat());
	useEffect(() => {
		const media = window.matchMedia?.("(max-width: 45rem)");
		const resize = () => setSidebarOpen(!media?.matches);
		media?.addEventListener?.("change", resize);
		return () => media?.removeEventListener?.("change", resize);
	}, []);
	return (
		<section className="chat" aria-labelledby="chat-heading">
			<Conversations
				key={String(temporary)}
				active={active}
				temporary={temporary}
				onToggleTemporary={setTemporary}
				sidebarOpen={sidebarOpen}
				onToggleSidebar={setSidebarOpen}
				selectedProjectId={selectedProjectId}
				selectedProjectName={selectedProjectName}
				needsModelSetup={needsModelSetup}
				availableUpdate={availableUpdate}
				updateBusy={updateBusy}
				onUpdateAndRestart={onUpdateAndRestart}
				onOpenSettings={onOpenSettings}
				onOpenCitation={onOpenCitation}
			/>
		</section>
	);
}

/**
 * [INPUT]: ChatWorkspace supplies the draft state, branch history, live output and citation actions.
 * [OUTPUT]: ChatTranscript presents the greeting, turns, streaming status and keyboard-accessible turn actions.
 * [POS]: The transcript owns its scroll container and follows output while the reader stays at the end.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
	lazy,
	type RefObject,
	Suspense,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { Message, VerifiedCitation } from "./lib/ipc/chat";
import { Button, IconButton } from "./ui/primitives";

export interface LiveReply {
	input: string;
	output: string;
	citations?: VerifiedCitation[];
	abstained?: boolean;
	invalidCitationIds?: string[];
}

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
		<Suspense fallback={<p className="message-fallback">{text}</p>}>
			<Markdown text={text} streaming={streaming} />
		</Suspense>
	);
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
						disabled={!onOpenCitation}
						onClick={() => onOpenCitation?.(cite)}
					>
						<span>[{cite.citationId}]</span> {cite.displayName}{" "}
						<span>({loc})</span>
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

export function ChatTranscript({
	messages,
	live,
	loading,
	historyError,
	loadHistory,
	busy,
	followLatest,
	selectedProjectName,
	needsModelSetup,
	showStarters,
	onOpenCitation,
	onBranch,
	onPrompt,
}: {
	messages: Message[];
	live: LiveReply | null;
	loading: boolean;
	historyError: boolean;
	loadHistory: () => void;
	busy: boolean;
	followLatest: RefObject<boolean>;
	selectedProjectName: string | null;
	needsModelSetup?: boolean;
	showStarters: boolean;
	onOpenCitation?: (citation: VerifiedCitation) => void;
	onBranch: (id: string) => void;
	onPrompt: (text: string) => void;
}) {
	const transcript = useRef<HTMLElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const timelineRef = useRef<HTMLElement>(null);
	const [showScrollBottom, setShowScrollBottom] = useState(false);
	const [activeTurnOrdinal, setActiveTurnOrdinal] = useState<number | null>(
		null,
	);
	const [hoveredDot, setHoveredDot] = useState<{
		preview: string;
		top: number;
	} | null>(null);
	const [copyResult, setCopyResult] = useState<{
		message: Message;
		copied: boolean;
	} | null>(null);

	useEffect(() => {
		if (!copyResult?.copied) return;
		const timer = window.setTimeout(() => setCopyResult(null), 2000);
		return () => window.clearTimeout(timer);
	}, [copyResult]);

	async function copyReply(message: Message) {
		try {
			await navigator.clipboard.writeText(message.content);
			setCopyResult({ message, copied: true });
		} catch {
			setCopyResult({ message, copied: false });
		}
	}

	useEffect(() => {
		const box = transcript.current;
		const content = contentRef.current;
		if (!box || !content || typeof ResizeObserver === "undefined") return;
		let frame: number | undefined;
		const observer = new ResizeObserver(() => {
			if (frame !== undefined || !followLatest.current) return;
			frame = requestAnimationFrame(() => {
				frame = undefined;
				if (followLatest.current) box.scrollTop = box.scrollHeight;
			});
		});
		observer.observe(content);
		observer.observe(box);
		return () => {
			observer.disconnect();
			if (frame !== undefined) cancelAnimationFrame(frame);
		};
	}, [followLatest]);

	useEffect(() => {
		if (!live && messages.length === 0) return;
		const element = transcript.current;
		if (element && followLatest.current) {
			element.scrollTop = element.scrollHeight;
			setActiveTurnOrdinal(null);
			setShowScrollBottom(false);
		}
	}, [messages, live, followLatest]);

	const timelineTurns = useMemo(
		() => messages.filter((message) => message.role === "user"),
		[messages],
	);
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

	return (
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
				tabIndex={messages.length || live || historyError ? 0 : -1}
				aria-label="Messages"
				onScroll={(event) => {
					const box = event.currentTarget;
					const atBottom =
						box.scrollHeight - box.clientHeight - box.scrollTop <= 48;
					followLatest.current = atBottom;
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
							let first = 0;
							let end = timelineTurns.length;
							while (first < end) {
								const middle = Math.floor((first + end) / 2);
								const target = document.getElementById(
									`message-${timelineTurns[middle].ordinal}`,
								);
								if (target && target.getBoundingClientRect().top <= threshold) {
									first = middle + 1;
								} else {
									end = middle;
								}
							}
							const current = timelineTurns[Math.max(0, first - 1)].ordinal;
							setActiveTurnOrdinal((prev) =>
								prev === current ? prev : current,
							);
						}
					}
				}}
			>
				<div className="transcript-inner" ref={contentRef}>
					{messages.map((message) => (
						<article
							className={`message message-${message.role}`}
							id={`message-${message.ordinal}`}
							key={message.ordinal}
						>
							<div className="message-header">
								<strong className="sr-only">
									{message.role === "user" ? "You" : "Qevu"}
								</strong>
								{message.state && message.state !== "completed" && (
									<span className="message-state" data-state={message.state}>
										{message.state === "cancelled"
											? "Response stopped"
											: message.state === "running"
												? "In progress"
												: `Response ${message.state}`}
									</span>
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
								{message.role === "assistant" && message.content && (
									<IconButton
										label={
											copyResult?.message === message && copyResult.copied
												? "Copied"
												: "Copy reply"
										}
										onClick={() => copyReply(message)}
									>
										<svg
											width="16"
											height="16"
											viewBox="0 0 20 20"
											fill="none"
											stroke="currentColor"
											strokeWidth="1.5"
											strokeLinecap="round"
											aria-hidden="true"
										>
											{copyResult?.message === message && copyResult.copied ? (
												<path d="m3.5 10 4 4 9-9" />
											) : (
												<>
													<rect x="7" y="7" width="10" height="10" rx="2" />
													<path d="M4 13a2 2 0 0 1-1.5-2V4.5a2 2 0 0 1 2-2H11A2 2 0 0 1 13 4" />
												</>
											)}
										</svg>
										<span className="sr-only" role="status">
											{copyResult?.message === message && copyResult.copied
												? "Copied"
												: "Copy reply"}
										</span>
									</IconButton>
								)}
								{message.id && message.state !== "running" && (
									<IconButton
										label="Branch from message"
										disabled={busy || loading}
										onClick={() => {
											if (message.id) void onBranch(message.id);
										}}
									>
										<svg
											width="16"
											height="16"
											viewBox="0 0 20 20"
											fill="none"
											stroke="currentColor"
											strokeWidth="1.5"
											strokeLinecap="round"
											aria-hidden="true"
										>
											<circle cx="5" cy="4" r="2" />
											<circle cx="5" cy="16" r="2" />
											<circle cx="15" cy="4" r="2" />
											<path d="M5 6v8m10-8c0 6-10 3-10 8" />
										</svg>
										<span className="sr-only">Branch from message</span>
									</IconButton>
								)}
								{copyResult?.message === message && !copyResult.copied && (
									<span role="alert">
										Copy failed. Select the reply to copy it.
									</span>
								)}
							</div>
						</article>
					))}
					{live && (
						<>
							<article className="message message-user">
								<strong className="sr-only">You</strong>
								<p>{live.input}</p>
							</article>
							<article className="message message-assistant is-streaming">
								<strong className="sr-only">Qevu</strong>
								<AssistantText
									text={live.output}
									streaming={busy && !loading}
								/>
								<CitationLinks
									citations={live.citations}
									onOpenCitation={onOpenCitation}
								/>
							</article>
						</>
					)}
					{!messages.length && !live && !historyError && (
						<div className="chat-empty-state">
							{loading ? (
								<p role="status">Loading messages…</p>
							) : needsModelSetup ? (
								<>
									<h4>Choose a model for this chat</h4>
									<p>You can draft a message while the model downloads.</p>
								</>
							) : (
								<>
									<h4>How can I help?</h4>
									{showStarters && (
										<div className="starter-prompts">
											{[
												...(selectedProjectName
													? ["Summarize my selected project sources"]
													: []),
												"Compare these two options",
												"Turn these notes into a checklist",
											].map((prompt) => (
												<Button
													key={prompt}
													variant="quiet"
													className="starter-prompt-btn"
													onClick={() => onPrompt(prompt)}
												>
													{prompt}
												</Button>
											))}
										</div>
									)}
								</>
							)}
						</div>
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
										isActive ? "timeline-dot-btn is-active" : "timeline-dot-btn"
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
												behavior: window.matchMedia?.(
													"(prefers-reduced-motion: reduce)",
												).matches
													? "auto"
													: "smooth",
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
					aria-label="Scroll to latest"
					title="Scroll to latest"
					onClick={() => {
						const box = transcript.current;
						if (!box) return;
						box.scrollTop = box.scrollHeight;
						followLatest.current = true;
						setShowScrollBottom(false);
					}}
				>
					<svg
						width="18"
						height="18"
						viewBox="0 0 20 20"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.75"
						strokeLinecap="round"
						strokeLinejoin="round"
						aria-hidden="true"
					>
						<path d="M10 3v14m-6-6 6 6 6-6" />
					</svg>
					<span className="sr-only">Scroll to latest</span>
				</button>
			)}
		</div>
	);
}

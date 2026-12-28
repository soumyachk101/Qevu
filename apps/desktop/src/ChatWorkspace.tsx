/**
 * [INPUT]: Chat supplies an optional selection, scoped creation, model state and consent revisions.
 * [OUTPUT]: ChatWorkspace creates on first submission, streams replies and reloads the selected branch.
 * [POS]: One run lock spans creation and native startup. The composer retains the draft until the run starts.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
	useLayoutEffect,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import {
	ComposerActions,
	type RunPhase,
	VoiceStatus,
} from "./chat/ComposerActions";
import { ConversationOptions } from "./ConversationOptions";
import { ChatTranscript, type LiveReply } from "./ChatTranscript";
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
	type Message,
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

function sendError(error: unknown) {
	const code =
		typeof error === "object" && error !== null && "code" in error
			? String(error.code)
			: String(error);
	if (/cannot use system messages/i.test(code))
		return "This model can’t use project sources or saved memory. Choose Gemma or Qwen in Local models.";
	if (code === "VisionUnsupported")
		return "Select Gemma with the image projector, or remove the images before sending.";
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

export function ChatWorkspace({
	temporary,
	conversation,
	onCreate,
	active,
	refreshTitles,
	onActivity,
	selectedProjectId,
	selectedProjectName,
	needsModelSetup,
	modelId,
	modelChanging,
	memoryRevision,
	onOpenSettings,
	onOpenCitation,
}: {
	temporary: boolean;
	conversation?: Conversation;
	onCreate: () => Promise<string | undefined>;
	active: boolean;
	refreshTitles: () => void;
	onActivity?: (id: string) => void;
	selectedProjectId: string | null;
	selectedProjectName: string | null;
	needsModelSetup?: boolean;
	modelId?: string | null;
	modelChanging?: boolean;
	memoryRevision?: number;
	onOpenSettings?: (section?: SettingsSection) => void;
	onOpenCitation?: (citation: VerifiedCitation) => void;
}) {
	const [messages, setMessages] = useState<Message[]>([]);
	const id = conversation?.id ?? "";
	const [loading, setLoading] = useState(Boolean(id));
	const [historyError, setHistoryError] = useState(false);
	const [draft, setDraft] = useState("");
	const [phase, setPhase] = useState<RunPhase>("idle");
	const [live, setLive] = useState<LiveReply | null>(null);
	const [notice, setNotice] = useState("");
	const [retryText, setRetryText] = useState("");
	const [budget, setBudget] = useState<Budget | null>(null);
	const [branches, setBranches] = useState<Branch[]>([]);
	const [branch, setBranchId] = useState("");
	const branchId = branch || id;
	const [exportPreview, setExportPreview] = useState<ExportPayload | null>(
		null,
	);
	const [vision, setVision] = useState<VisionCapabilities | null>(null);
	const [attachments, setAttachments] = useState<StagedImageInfo[]>([]);
	const [imageError, setImageError] = useState("");
	const run = useRef<Run | null>(null);
	const historyVersion = useRef(0);
	const composerInput = useRef<HTMLTextAreaElement>(null);
	const nearBottom = useRef(true);
	const [voiceRecording, setVoiceRecording] = useState(false);
	const [voiceStarting, setVoiceStarting] = useState(false);
	const [voiceLevel, setVoiceLevel] = useState(0);
	const [voicePartial, setVoicePartial] = useState("");
	const [voiceError, setVoiceError] = useState("");
	const voiceActiveRef = useRef(false);
	const visible = useRef(active);
	voiceActiveRef.current = voiceRecording;

	useLayoutEffect(() => {
		const input = composerInput.current;
		if (!active || !input) return;
		if (!draft) {
			input.style.height = "auto";
			return;
		}
		function resize(field: HTMLTextAreaElement) {
			field.style.height = "auto";
			field.style.height = `${field.scrollHeight}px`;
		}
		resize(input);
		if (typeof ResizeObserver === "undefined") return;
		let width = input.clientWidth;
		const observer = new ResizeObserver(() => {
			if (width === input.clientWidth) return;
			width = input.clientWidth;
			resize(input);
		});
		observer.observe(input);
		return () => observer.disconnect();
	}, [active, draft]);

	useEffect(() => {
		visible.current = active;
		if (!active) {
			setVoiceRecording(false);
			setVoicePartial("");
		}
		return () => {
			visible.current = false;
			if (voiceActiveRef.current) {
				void cancelVoiceRecording().catch(() => {});
			}
		};
	}, [active]);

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
			if (!visible.current) return;
			if (!caps.sttAvailable) {
				setVoiceError(
					caps.reason || "On-device voice dictation is unavailable.",
				);
				return;
			}
			await startVoiceRecording();
			if (!visible.current) {
				await cancelVoiceRecording();
				return;
			}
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
				rows.some((row) => row.id === (prev || id))
					? prev
					: (rows[0]?.id ?? id),
			);
		} catch {
			// Ignore when host fixture does not implement branch commands.
		}
	}, [temporary, id]);

	const loadHistory = useCallback(
		async (target = id) => {
			if (!target) return;
			const version = ++historyVersion.current;
			setLoading(true);
			setHistoryError(false);
			try {
				const rows: Message[] = [];
				let cursor = 0;
				const targetBranch =
					branchId && branchId !== target ? branchId : undefined;
				for (;;) {
					const page = await historyPage(
						temporary,
						target,
						cursor,
						targetBranch,
					);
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
		},
		[temporary, id, branchId],
	);

	useEffect(() => {
		void loadBranches();
	}, [loadBranches]);

	useEffect(() => {
		if (phase !== "idle" || !active || modelChanging) return;
		let mounted = true;
		setVision(null);
		if (modelId === null) {
			return;
		}
		const refreshVision = () => {
			visionCapabilities().then(
				(caps) => {
					if (mounted) setVision(caps);
				},
				() => {
					if (mounted) setVision(null);
				},
			);
		};
		refreshVision();
		window.addEventListener("focus", refreshVision);
		return () => {
			mounted = false;
			window.removeEventListener("focus", refreshVision);
		};
	}, [phase, active, modelId, modelChanging]);

	useEffect(() => {
		// A first send already owns the empty history when its ID arrives.
		if (!run.current) void loadHistory();
	}, [loadHistory]);

	useEffect(() => {
		return () => {
			historyVersion.current++;
			const previous = run.current;
			run.current = null;
			if (previous?.id && !previous.terminal)
				void stopChat(previous.id).catch(() => {});
		};
	}, []);

	async function send(text: string) {
		if (run.current || loading || historyError || !text.trim()) return;
		if (voiceRecording || voiceStarting) return;
		if (modelChanging || needsModelSetup || modelId === null) {
			setNotice(
				modelChanging
					? "Wait for the model to load."
					: "Choose a text model in Local models to send this message.",
			);
			return;
		}
		if (attachments.length && !vision?.runtimeVisionReady) {
			setNotice("Remove the images or switch to a model with image support.");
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

		const conversationId = id || (await onCreate()) || "";
		if (run.current !== current) return;
		if (!conversationId) {
			run.current = null;
			setPhase("idle");
			setNotice("Couldn’t create a conversation. Try sending again.");
			setRetryText(text);
			return;
		}

		async function finish(outcome: string, error?: unknown) {
			current.terminal = true;
			setPhase("refreshing");
			if (outcome === "failed") {
				setRetryText(text);
				setDraft(text);
				setNotice(sendError(error));
			} else if (outcome === "cancelled") {
				setNotice("Response stopped.");
			}
			await loadHistory(conversationId);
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
				onActivity?.(conversationId);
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
				conversationId,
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
		if (!active) return;
		function keydown(event: KeyboardEvent) {
			if (event.key !== "Escape" || event.isComposing || event.defaultPrevented)
				return;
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
				setNotice("Switched to a new branch.");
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
	const status = modelChanging
		? "Loading model…"
		: phase === "starting"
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
			className="conversation"
			data-empty={!hasMessages && !historyError}
			aria-label="Selected conversation"
		>
			<ConversationOptions
				id={id}
				branchId={branchId}
				branches={branches}
				selectedProjectName={selectedProjectName}
				showConversationTools={showConversationTools}
				busy={busy}
				exportDisabled={busy || loading || historyError}
				exportPreview={exportPreview}
				onBranchChange={(next) => {
					setBranchId(next);
					setExportPreview(null);
				}}
				onDeleteBranch={handleDeleteBranch}
				onExport={handleExport}
				onClosePreview={() => setExportPreview(null)}
			/>
			<ChatTranscript
				messages={messages}
				live={live}
				loading={loading}
				historyError={historyError}
				loadHistory={() => void loadHistory()}
				busy={busy}
				followLatest={nearBottom}
				selectedProjectName={selectedProjectName}
				needsModelSetup={needsModelSetup}
				showStarters={Boolean(id) && !busy}
				onOpenCitation={onOpenCitation}
				onBranch={handleCreateBranch}
				onPrompt={(prompt) => {
					setDraft(prompt);
					composerInput.current?.focus();
				}}
			/>
			<div className="composer-dock">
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
						rows={1}
						placeholder={temporary ? "Message privately…" : "Message Qevu…"}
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
					<VoiceStatus
						voiceStarting={voiceStarting}
						voiceRecording={voiceRecording}
						voiceLevel={voiceLevel}
						voicePartial={voicePartial}
						voiceError={voiceError}
						onCancel={cancelAudioMode}
						onDone={toggleAudioMode}
						onOpenSettings={onOpenSettings}
						onDismiss={() => setVoiceError("")}
					/>
					<div className="composer-footer">
						<small id="chat-shortcuts" className="sr-only">
							Enter to send · Shift+Enter for a new line · Escape to stop
						</small>
						<ImageAttachmentBar
							capabilities={vision}
							attachments={attachments}
							disabled={busy || loading || historyError || !!modelChanging}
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
								onOpenSettings &&
								!needsModelSetup &&
								vision &&
								!vision.projectorInstalled &&
								modelId?.toLowerCase().includes("gemma-4-e2b")
									? () => onOpenSettings("models")
									: undefined
							}
						/>
						<ComposerActions
							phase={phase}
							disabled={
								loading ||
								historyError ||
								!!modelChanging ||
								!!needsModelSetup ||
								modelId === null
							}
							hasText={Boolean(draft.trim())}
							voiceRecording={voiceRecording}
							voiceStarting={voiceStarting}
							onToggleAudio={toggleAudioMode}
							onStop={stop}
							onRetry={
								retry && (!draft || draft === retry)
									? () => send(retry)
									: undefined
							}
						/>
					</div>
				</form>
				{(status || notice || budget) && (
					<div className="composer-meta">
						<p role={retryText ? "alert" : "status"}>
							{[status, notice].filter(Boolean).join(" ")}
						</p>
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
				{!temporary && id && hasMessages && (
					<PersonalMemory
						key={memoryRevision}
						conversationId={id}
						messages={messages}
					/>
				)}
			</div>
		</section>
	);
}

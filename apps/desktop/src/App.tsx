/**
 * [INPUT]: Chat, model inventory, appearance preference and Rust metadata drive the desktop shell.
 * [OUTPUT]: App opens model setup on first launch and keeps appearance and chat accessible.
 * [POS]: Root desktop view. Setup and metadata stay available during chat recovery.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { AppearanceSettings } from "./AppearanceSettings";
import { BackupPanel } from "./BackupPanel";
import { Chat } from "./Chat";
import { type AppInfo, readAppInfo } from "./lib/ipc/app-info";
import type { VerifiedCitation } from "./lib/ipc/chat";
import type { Project } from "./lib/ipc/projects";
import { ModelManager, type TextModelStatus } from "./ModelManager";
import { type CitationTarget, Projects } from "./Projects";
import { ToolsPanel } from "./ToolsPanel";
import { VoicePanel } from "./VoicePanel";
import { WebPanel } from "./WebPanel";

type State =
	| { kind: "loading" }
	| { kind: "ready"; info: AppInfo }
	| { kind: "error" };

export function App() {
	const setup = useRef<HTMLDetailsElement>(null);
	const setupSeen = useRef(false);
	const guideSetup = useCallback((status: TextModelStatus) => {
		if (setupSeen.current || !setup.current) return;
		setupSeen.current = true;
		if (status !== "ready" && status !== "busy") setup.current.open = true;
	}, []);
	const [state, setState] = useState<State>({ kind: "loading" });
	const [workspaceRevision, setWorkspaceRevision] = useState(0);
	const [selectedProject, setSelectedProject] = useState<Project | null>(null);
	const [citationTarget, setCitationTarget] = useState<CitationTarget | null>(
		null,
	);
	const projectsPanel = useRef<HTMLDetailsElement>(null);

	const openCitation = useCallback((citation: VerifiedCitation) => {
		if (projectsPanel.current) projectsPanel.current.open = true;
		setCitationTarget({
			projectId: citation.projectId,
			documentId: citation.documentId,
			page: citation.page,
			lineStart: citation.lineStart,
			lineEnd: citation.lineEnd,
		});
	}, []);

	useEffect(() => {
		if (state.kind !== "loading") return;
		let active = true;
		readAppInfo().then(
			(info) => {
				if (active) setState({ kind: "ready", info });
			},
			() => {
				if (active) setState({ kind: "error" });
			},
		);
		return () => {
			active = false;
		};
	}, [state.kind]);

	function retry() {
		setState({ kind: "loading" });
	}

	return (
		<main>
			<header className="app-heading">
				<h1>qevu</h1>
				<AppearanceSettings />
			</header>
			<Chat
				key={workspaceRevision}
				selectedProjectId={selectedProject?.id ?? null}
				selectedProjectName={selectedProject?.name ?? null}
				onOpenCitation={openCitation}
			/>
			<details
				ref={setup}
				className="model-settings"
				onToggle={() => {
					setupSeen.current = true;
				}}
			>
				<summary>Local models</summary>
				<ModelManager onTextStatus={guideSetup} />
			</details>
			<details ref={projectsPanel} className="model-settings">
				<summary>Projects &amp; sources</summary>
				<Projects
					selectedProjectId={selectedProject?.id ?? null}
					onSelectProject={setSelectedProject}
					citationTarget={citationTarget}
					onClearCitationTarget={() => setCitationTarget(null)}
				/>
			</details>
			<details className="tools-settings">
				<summary>Local tools</summary>
				<ToolsPanel />
			</details>
			<details className="backup-panel">
				<summary>Backup &amp; recovery</summary>
				<BackupPanel
					onRestored={() => setWorkspaceRevision((value) => value + 1)}
				/>
			</details>
			<details className="voice-panel">
				<summary>Voice (offline)</summary>
				<VoicePanel />
			</details>
			<details className="web-panel">
				<summary>Web retrieval</summary>
				<WebPanel />
			</details>
			<output>
				{state.kind === "loading" && "Reading desktop version…"}
				{state.kind === "ready" &&
					`${state.info.productName} ${state.info.version} · ${state.info.platform} (${state.info.arch})`}
				{state.kind === "error" && "Couldn’t read the desktop version."}
			</output>
			{state.kind === "error" && (
				<button type="button" onClick={retry}>
					Try again
				</button>
			)}
		</main>
	);
}

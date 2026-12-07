/**
 * [INPUT]: Chat workspace, SettingsPage, local model/update status, and Rust host metadata.
 * [OUTPUT]: Root desktop shell switching cleanly between the primary Gemini-style Chat workspace and dedicated Settings page.
 * [POS]: Top-level desktop view controller; preserves active chat drafts and model/update transfers across view transitions.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useState } from "react";
import { Chat } from "./Chat";
import { type AppInfo, readAppInfo } from "./lib/ipc/app-info";
import type { VerifiedCitation } from "./lib/ipc/chat";
import type { Project } from "./lib/ipc/projects";
import type { TextModelStatus } from "./ModelManager";
import type { CitationTarget } from "./Projects";
import { SettingsPage, type SettingsSection } from "./SettingsPage";

type State =
	| { kind: "loading" }
	| { kind: "ready"; info: AppInfo }
	| { kind: "error" };

export function App() {
	const [state, setState] = useState<State>({ kind: "loading" });
	const [view, setView] = useState<"chat" | "settings">("chat");
	const [settingsSection, setSettingsSection] =
		useState<SettingsSection>("general");
	const [textModelStatus, setTextModelStatus] =
		useState<TextModelStatus | null>(null);
	const [availableUpdate, setAvailableUpdate] = useState<string | null>(null);
	const [workspaceRevision, setWorkspaceRevision] = useState(0);
	const [selectedProject, setSelectedProject] = useState<Project | null>(null);
	const [citationTarget, setCitationTarget] = useState<CitationTarget | null>(
		null,
	);

	const openSettings = useCallback((section: SettingsSection = "general") => {
		setSettingsSection(section);
		setView("settings");
	}, []);

	const openCitation = useCallback((citation: VerifiedCitation) => {
		setCitationTarget({
			projectId: citation.projectId,
			documentId: citation.documentId,
			page: citation.page,
			lineStart: citation.lineStart,
			lineEnd: citation.lineEnd,
		});
		setSettingsSection("projects");
		setView("settings");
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

	const needsModelSetup =
		textModelStatus !== null &&
		textModelStatus !== "ready" &&
		textModelStatus !== "busy";

	return (
		<main className="app-shell">
			{state.kind === "error" && view === "chat" && (
				<div className="host-error-banner" role="alert">
					<span>Couldn’t read the desktop version.</span>
					<button type="button" onClick={retry}>
						Try again
					</button>
				</div>
			)}
			<div
				className={
					view === "chat" ? "workspace-chat" : "workspace-chat is-hidden"
				}
				aria-hidden={view !== "chat"}
			>
				<Chat
					key={workspaceRevision}
					active={view === "chat"}
					selectedProjectId={selectedProject?.id ?? null}
					selectedProjectName={selectedProject?.name ?? null}
					needsModelSetup={needsModelSetup}
					availableUpdate={availableUpdate}
					onOpenSettings={openSettings}
					onOpenCitation={openCitation}
				/>
			</div>
			<SettingsPage
				visible={view === "settings"}
				activeSection={settingsSection}
				onSelectSection={setSettingsSection}
				onClose={() => setView("chat")}
				hostState={state}
				onRetryHost={retry}
				onTextModelStatus={setTextModelStatus}
				onUpdateFound={setAvailableUpdate}
				selectedProjectId={selectedProject?.id ?? null}
				onSelectProject={setSelectedProject}
				citationTarget={citationTarget}
				onClearCitationTarget={() => setCitationTarget(null)}
				onWorkspaceRestored={() => setWorkspaceRevision((value) => value + 1)}
			/>
		</main>
	);
}

/**
 * [INPUT]: Native preferences, models, conversations, package metadata and release checks.
 * [OUTPUT]: App supplies Settings through SidebarFooterContext and the return action through Chat navigation.
 * [POS]: App keeps Chat and model jobs mounted across routes. Restore replaces the chat scope.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Chat } from "./Chat";
import { type AppInfo, readAppInfo } from "./lib/ipc/app-info";
import type { VerifiedCitation } from "./lib/ipc/chat";
import { readPreferences, savePreferences } from "./lib/ipc/preferences";
import type { Project } from "./lib/ipc/projects";
import {
	checkAppUpdates,
	installAppUpdate,
	restartApp,
	type UpdateCheckResult,
	type UpdateInstallResult,
} from "./lib/ipc/updates";
import { ModelLibrary } from "./models/ModelLibrary";
import { ModelPicker } from "./models/ModelPicker";
import { useLocalModels } from "./models/useLocalModels";
import { type CitationTarget, Projects } from "./Projects";
import {
	SettingsPage,
	type SettingsPreferences,
	type SettingsSection,
} from "./SettingsPage";
import { ToolsPanel } from "./ToolsPanel";
import { SidebarFooterContext } from "./ui/AppShell";
import { Button } from "./ui/primitives";

type AppView = "chat" | "projects" | "tools" | "settings";

type State =
	| { kind: "loading" }
	| { kind: "ready"; info: AppInfo }
	| { kind: "error" };

export function App({
	initialPreferences,
}: {
	initialPreferences?: SettingsPreferences | null;
} = {}) {
	const [preferences, setPreferences] = useState(initialPreferences);
	const preferenceVersion = useRef(0);
	const updateVersion = useRef(0);
	const launchChecked = useRef(false);
	const loadPreferences = useCallback(async () => {
		const version = ++preferenceVersion.current;
		setPreferences(undefined);
		const saved = await readPreferences().catch(() => null);
		if (preferenceVersion.current === version) setPreferences(saved);
	}, []);

	useEffect(() => {
		if (initialPreferences === undefined) void loadPreferences();
		return () => {
			preferenceVersion.current++;
			updateVersion.current++;
		};
	}, [initialPreferences, loadPreferences]);

	async function commitPreferences(next: SettingsPreferences) {
		const version = ++preferenceVersion.current;
		const saved = await savePreferences(next);
		if (preferenceVersion.current === version) setPreferences(saved);
	}

	const [state, setState] = useState<State>({ kind: "loading" });
	const [view, setView] = useState<AppView>("chat");
	const settingsButton = useRef<HTMLButtonElement>(null);
	const previousView = useRef<AppView>(view);

	useEffect(() => {
		if (previousView.current === view) return;
		const cameFromSettings = previousView.current === "settings";
		previousView.current = view;
		if (cameFromSettings && view === "chat") settingsButton.current?.focus();
	}, [view]);
	const [settingsSection, setSettingsSection] =
		useState<SettingsSection>("general");
	const inChat = view === "chat";
	const inSettings = view === "settings";
	const [memoryRevision, setMemoryRevision] = useState(0);
	const local = useLocalModels();
	const { library } = local;
	const [updateCheck, setUpdateCheck] = useState<UpdateCheckResult | null>(
		null,
	);
	const [installResult, setInstallResult] =
		useState<UpdateInstallResult | null>(null);
	const [updateChecking, setUpdateChecking] = useState(false);
	const [updateInstalling, setUpdateInstalling] = useState(false);
	const [updateRestarting, setUpdateRestarting] = useState(false);
	const [updateNotice, setUpdateNotice] = useState("");
	const [updateError, setUpdateError] = useState("");
	const [workspaceRevision, setWorkspaceRevision] = useState(0);
	const [selectedProject, setSelectedProject] = useState<Project | null>(null);
	const [citationTarget, setCitationTarget] = useState<CitationTarget | null>(
		null,
	);

	const openSettings = useCallback((section: SettingsSection = "general") => {
		if (section === "projects") {
			setView("projects");
			return;
		}
		if (section === "tools") {
			setView("tools");
			return;
		}
		setSettingsSection(section);
		setView("settings");
	}, []);

	useEffect(() => {
		function shortcut(event: KeyboardEvent) {
			if (
				event.defaultPrevented ||
				event.isComposing ||
				document.querySelector("dialog[open]")
			)
				return;
			if (event.key === "," && (event.metaKey || event.ctrlKey)) {
				event.preventDefault();
				if (!inSettings) openSettings();
			} else if (
				(event.metaKey || event.ctrlKey) &&
				!event.shiftKey &&
				!event.altKey
			) {
				if (event.key === "1") {
					event.preventDefault();
					setView("chat");
				} else if (event.key === "2") {
					event.preventDefault();
					setView("projects");
				} else if (event.key === "3") {
					event.preventDefault();
					setView("tools");
				}
			} else if (inSettings && event.key === "Escape") {
				if (
					event.target instanceof HTMLElement &&
					event.target.matches(
						"input, textarea, select, [contenteditable=true]",
					)
				)
					return;
				event.preventDefault();
				setView("chat");
			}
		}
		window.addEventListener("keydown", shortcut);
		return () => window.removeEventListener("keydown", shortcut);
	}, [inSettings, openSettings]);

	const openCitation = useCallback((citation: VerifiedCitation) => {
		setCitationTarget({
			projectId: citation.projectId,
			documentId: citation.documentId,
			page: citation.page,
			lineStart: citation.lineStart,
			lineEnd: citation.lineEnd,
		});
		setView("projects");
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

	useEffect(() => {
		if (state.kind !== "ready" || !preferences || launchChecked.current) return;
		launchChecked.current = true;
		if (!preferences.autoCheckUpdates) return;
		const version = ++updateVersion.current;
		void checkAppUpdates(true)
			.then((result) => {
				if (version === updateVersion.current) setUpdateCheck(result);
			})
			.catch(() => {});
	}, [state.kind, preferences]);

	const handleManualUpdateCheck = useCallback(async () => {
		if (updateChecking || updateInstalling || updateRestarting) return;
		launchChecked.current = true;
		updateVersion.current++;
		setUpdateChecking(true);
		setUpdateError("");
		setUpdateNotice("");
		setInstallResult(null);
		try {
			const res = await checkAppUpdates(false);
			setUpdateCheck(res);
			if (!res.updateAvailable) {
				setUpdateNotice(
					res.tag
						? `You are up to date on Qevu v${res.currentVersion}.`
						: "No published GitHub releases were found yet.",
				);
			}
		} catch (err) {
			setUpdateError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Couldn’t check for updates.",
			);
		} finally {
			setUpdateChecking(false);
		}
	}, [updateChecking, updateInstalling, updateRestarting]);

	const handleRestart = useCallback(async () => {
		if (updateRestarting) return;
		setUpdateRestarting(true);
		setUpdateError("");
		try {
			setUpdateNotice("Restarting Qevu cleanly…");
			await restartApp();
		} catch (err) {
			setUpdateRestarting(false);
			setUpdateError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Couldn’t restart Qevu automatically.",
			);
		}
	}, [updateRestarting]);

	const handleUpdateAndRestart = useCallback(async () => {
		if (!updateCheck?.updateAvailable) return;
		if (!updateCheck.asset) {
			openSettings("updates");
			return;
		}
		if (updateChecking || updateInstalling || updateRestarting) return;
		setUpdateInstalling(true);
		setUpdateError("");
		setUpdateNotice("Downloading and verifying release…");
		try {
			const res = await installAppUpdate(
				updateCheck.latestVersion,
				updateCheck.asset,
			);
			setInstallResult(res);
			if (res.requiresRestart) {
				setUpdateRestarting(true);
				setUpdateNotice(`Installed v${res.version}. Restarting Qevu cleanly…`);
				await restartApp();
			} else {
				setUpdateNotice(res.message);
				openSettings("updates");
			}
		} catch (err) {
			setUpdateRestarting(false);
			setUpdateError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Verified update download failed.",
			);
			openSettings("updates");
		} finally {
			setUpdateInstalling(false);
		}
	}, [
		updateCheck,
		updateChecking,
		updateInstalling,
		updateRestarting,
		openSettings,
	]);

	function retry() {
		setState({ kind: "loading" });
	}

	function openModels() {
		openSettings("models");
	}

	function restoreWorkspace() {
		setWorkspaceRevision((value) => value + 1);
		setSelectedProject(null);
		setCitationTarget(null);
		void loadPreferences();
		local.refresh();
	}

	const modelNotice = local.error && (
		<div className="host-error-banner" role="alert">
			{local.error}
			<Button disabled={local.reading} onClick={local.refresh}>
				Refresh models
			</Button>
		</div>
	);

	const sidebarFooter = !inSettings && (
		<nav className="window-navigation" aria-label="Workspace settings">
			<Button
				ref={settingsButton}
				variant="quiet"
				title="Settings"
				aria-label="Settings"
				aria-keyshortcuts="Meta+, Control+,"
				onClick={() => openSettings("general")}
			>
				<svg
					aria-hidden="true"
					width="17"
					height="17"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.7"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M10 2h4l.6 2.5 2.6 1.5 2.5-.7 2 3.4-1.7 1.8v3l1.7 1.8-2 3.4-2.5-.7-2.6 1.5L14 22h-4l-.6-2.5L6.8 18l-2.5.7-2-3.4L4 13.5v-3L2.3 8.7l2-3.4 2.5.7 2.6-1.5Z" />
					<circle cx="12" cy="12" r="3.5" />
				</svg>
				<span>Settings</span>
				{updateCheck?.updateAvailable ? (
					<span className="qv-sidebar-update-dot">
						v{updateCheck.latestVersion}
					</span>
				) : (
					<kbd className="sidebar-kbd">
						{navigator.platform.startsWith("Mac") ? "⌘," : "Ctrl+,"}
					</kbd>
				)}
			</Button>
		</nav>
	);

	const workspaceNav = (
		<fieldset className="sidebar-workspace-nav" aria-label="Workspace">
			<Button
				variant="quiet"
				className="workspace-nav-btn"
				aria-current={view === "chat" ? "page" : undefined}
				aria-keyshortcuts="Meta+1 Control+1"
				onClick={() => setView("chat")}
			>
				<svg
					aria-hidden="true"
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
				</svg>
				<span>Chat</span>
				<kbd className="sidebar-kbd">
					{navigator.platform.startsWith("Mac") ? "⌘1" : "Ctrl+1"}
				</kbd>
			</Button>
			<Button
				variant="quiet"
				className="workspace-nav-btn"
				aria-current={view === "projects" ? "page" : undefined}
				aria-keyshortcuts="Meta+2 Control+2"
				onClick={() => setView("projects")}
			>
				<svg
					aria-hidden="true"
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M3 7V5a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
				</svg>
				<span>Projects</span>
				{selectedProject ? (
					<span className="workspace-nav-meta" title={selectedProject.name}>
						{selectedProject.name}
					</span>
				) : (
					<kbd className="sidebar-kbd">
						{navigator.platform.startsWith("Mac") ? "⌘2" : "Ctrl+2"}
					</kbd>
				)}
			</Button>
			<Button
				variant="quiet"
				className="workspace-nav-btn"
				aria-current={view === "tools" ? "page" : undefined}
				aria-keyshortcuts="Meta+3 Control+3"
				onClick={() => setView("tools")}
			>
				<svg
					aria-hidden="true"
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<rect width="16" height="20" x="4" y="2" rx="2" />
					<line x1="8" x2="16" y1="6" y2="6" />
					<path d="M8 10h.01M12 10h.01M16 10h.01M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01M16 18h.01" />
				</svg>
				<span>Tools</span>
				<kbd className="sidebar-kbd">
					{navigator.platform.startsWith("Mac") ? "⌘3" : "Ctrl+3"}
				</kbd>
			</Button>
		</fieldset>
	);

	const secondaryToolbar =
		view === "projects" || view === "tools" ? (
			<div className="chat-heading" data-tauri-drag-region>
				<h3 className="chat-current-title">
					{view === "projects" ? "Projects" : "Tools"}
				</h3>
				{updateCheck?.updateAvailable && (
					<Button
						className="header-update-btn"
						disabled={updateInstalling || updateRestarting}
						onClick={handleUpdateAndRestart}
					>
						{updateInstalling || updateRestarting
							? "Updating…"
							: `Update & Restart · v${updateCheck.latestVersion}`}
					</Button>
				)}
			</div>
		) : undefined;

	const workspace = (
		<Chat
			active={inChat}
			showSidebar={!inSettings}
			workspaceNav={workspaceNav}
			toolbarOverride={secondaryToolbar}
			workspaceRevision={workspaceRevision}
			memoryRevision={memoryRevision}
			selectedProjectId={selectedProject?.id}
			selectedProjectName={selectedProject?.name}
			needsModelSetup={local.needsSetup}
			modelChanging={local.selecting}
			modelId={library.activeModelId}
			onRefreshModel={local.refreshActive}
			availableUpdate={
				updateCheck?.updateAvailable ? updateCheck.latestVersion : null
			}
			updateBusy={updateInstalling || updateRestarting}
			onUpdateAndRestart={handleUpdateAndRestart}
			onOpenSettings={openSettings}
			onOpenCitation={openCitation}
			navigation={
				inSettings && (
					<nav className="window-navigation" aria-label="Workspace">
						<Button variant="quiet" onClick={() => setView("chat")}>
							<svg
								aria-hidden="true"
								width="16"
								height="16"
								viewBox="0 0 16 16"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.6"
								strokeLinecap="round"
								strokeLinejoin="round"
							>
								<path d="M10 3 5 8l5 5" />
							</svg>
							Back to chat
						</Button>
					</nav>
				)
			}
			modelPicker={
				<ModelPicker
					models={library.models}
					activeModelId={library.activeModelId}
					disabled={local.selecting}
					onSelect={library.onSelect}
					onOpenLibrary={openModels}
				/>
			}
			notices={
				<>
					{state.kind === "error" && (
						<div className="host-error-banner" role="alert">
							Couldn’t read the desktop version.
							<Button onClick={retry}>Try again</Button>
						</div>
					)}
					{preferences === null && (
						<div className="host-error-banner" role="alert">
							Couldn’t load preferences. Launch update checks are off.
							<Button onClick={loadPreferences}>Retry preferences</Button>
						</div>
					)}
					{modelNotice}
				</>
			}
		>
			{view === "projects" && (
				<section className="workspace-page" aria-label="Projects workspace">
					<div className="workspace-page-scroll">
						<div className="workspace-page-inner is-wide">
							<header className="workspace-page-header">
								<h2>Projects & sources</h2>
								<p>
									Create local projects, preview folders before indexing, and
									inspect verified citations used in Chat.
								</p>
							</header>
							<Projects
								selectedProjectId={selectedProject?.id ?? null}
								onSelectProject={setSelectedProject}
								citationTarget={citationTarget}
								onClearCitationTarget={() => setCitationTarget(null)}
							/>
						</div>
					</div>
				</section>
			)}
			{view === "tools" && (
				<section className="workspace-page" aria-label="Tools workspace">
					<div className="workspace-page-scroll">
						<div className="workspace-page-inner">
							<header className="workspace-page-header">
								<h2>Local tools</h2>
								<p>
									Run the calculator, check local or UTC time, or read a file
									you explicitly grant access to. Every action shows its scope
									for approval first.
								</p>
							</header>
							<ToolsPanel />
						</div>
					</div>
				</section>
			)}
			<SettingsPage
				visible={inSettings}
				activeSection={settingsSection}
				onSelectSection={setSettingsSection}
				onClose={() => setView("chat")}
				hostState={state}
				onRetryHost={retry}
				preferences={preferences ?? null}
				preferencesError={
					preferences === null ? "Couldn’t read preferences." : ""
				}
				onSavePreferences={commitPreferences}
				onMemoryChange={() => setMemoryRevision((revision) => revision + 1)}
				onRetryPreferences={loadPreferences}
				modelsContent={
					<>
						{modelNotice}
						{!local.error && (
							<div className="qv-model-overview">
								<span className="qv-description">
									{local.needsSetup
										? "Install a model or import its matching GGUF file, then select it for chat."
										: "Models run locally. Downloads start only with your approval."}
								</span>
								<Button disabled={local.reading} onClick={local.refresh}>
									{local.reading ? "Checking local models…" : "Refresh models"}
								</Button>
							</div>
						)}
						{library.models.length ? (
							<ModelLibrary {...library} />
						) : (
							!local.reading &&
							!local.error && (
								<p role="status">
									No models found. Refresh the catalog or check the desktop
									installation.
								</p>
							)
						)}
					</>
				}
				updateCheck={updateCheck}
				installResult={installResult}
				updateChecking={updateChecking}
				updateInstalling={updateInstalling}
				updateRestarting={updateRestarting}
				updateNotice={updateNotice}
				updateError={updateError}
				onCheckUpdates={handleManualUpdateCheck}
				onUpdateAndRestart={handleUpdateAndRestart}
				onRestart={handleRestart}
				selectedProjectId={selectedProject?.id ?? null}
				onSelectProject={setSelectedProject}
				onOpenProjects={() => setView("projects")}
				citationTarget={citationTarget}
				onClearCitationTarget={() => setCitationTarget(null)}
				onWorkspaceRestored={restoreWorkspace}
			/>
		</Chat>
	);
	return (
		<SidebarFooterContext value={sidebarFooter}>
			{workspace}
		</SidebarFooterContext>
	);
}

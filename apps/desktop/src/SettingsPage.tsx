/**
 * [INPUT]: Active section selection, host metadata, project selection callbacks, and model/update status listeners.
 * [OUTPUT]: Dedicated full-window Settings workspace organized into Workspace, Capabilities, and System categories.
 * [POS]: Isolates configuration, downloads, tools, backups, voice, web retrieval, and updates from the primary Gemini chat view.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { ReactNode } from "react";
import { AppearanceSettings } from "./AppearanceSettings";
import { AudioLinesIcon } from "./AudioLinesIcon";
import { BackupPanel } from "./BackupPanel";
import type { AppInfo } from "./lib/ipc/app-info";
import { restartApp } from "./lib/ipc/updates";
import type { Project } from "./lib/ipc/projects";
import { ModelManager, type TextModelStatus } from "./ModelManager";
import { type CitationTarget, Projects } from "./Projects";
import { ToolsPanel } from "./ToolsPanel";
import { UpdatesPanel } from "./UpdatesPanel";
import { VoicePanel } from "./VoicePanel";
import { WebPanel } from "./WebPanel";
import { WorkspaceMark } from "./WorkspaceIntro";

export type SettingsSection =
	| "general"
	| "models"
	| "projects"
	| "tools"
	| "backup"
	| "voice"
	| "web"
	| "updates";

type HostState =
	| { kind: "loading" }
	| { kind: "ready"; info: AppInfo }
	| { kind: "error" };

function sectionIcon(id: SettingsSection): ReactNode {
	switch (id) {
		case "general":
			return (
				<svg
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.9"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<circle cx="12" cy="12" r="4" />
					<path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
				</svg>
			);
		case "models":
			return (
				<svg
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.9"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
					<path d="M3.3 7 12 12l8.7-5M12 22V12" />
				</svg>
			);
		case "projects":
			return (
				<svg
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.9"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
				</svg>
			);
		case "tools":
			return (
				<svg
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.9"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
				</svg>
			);
		case "voice":
			return <AudioLinesIcon size={16} />;
		case "web":
			return (
				<svg
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.9"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<circle cx="12" cy="12" r="10" />
					<path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
				</svg>
			);
		case "backup":
			return (
				<svg
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.9"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
				</svg>
			);
		case "updates":
			return (
				<svg
					width="16"
					height="16"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.9"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
					<path d="M21 3v5h-5" />
				</svg>
			);
	}
}

const navGroups: ReadonlyArray<{
	group: string;
	items: ReadonlyArray<{ id: SettingsSection; label: string }>;
}> = [
	{
		group: "Workspace",
		items: [
			{ id: "general", label: "General" },
			{ id: "models", label: "Local models" },
			{ id: "projects", label: "Projects & sources" },
		],
	},
	{
		group: "Capabilities",
		items: [
			{ id: "tools", label: "Tools & permissions" },
			{ id: "voice", label: "Voice (offline)" },
			{ id: "web", label: "Web retrieval" },
		],
	},
	{
		group: "System",
		items: [
			{ id: "backup", label: "Backup & recovery" },
			{ id: "updates", label: "Updates & restart" },
		],
	},
];

export function SettingsPage({
	visible,
	activeSection,
	onSelectSection,
	onClose,
	hostState,
	onRetryHost,
	onTextModelStatus,
	updateCheck = null,
	installResult = null,
	updateChecking = false,
	updateInstalling = false,
	updateRestarting = false,
	updateNotice = "",
	updateError = "",
	autoCheckUpdates = true,
	onToggleAutoCheck,
	onCheckUpdates,
	onUpdateAndRestart,
	onRestart,
	onUpdateFound,
	selectedProjectId,
	onSelectProject,
	citationTarget,
	onClearCitationTarget,
	onWorkspaceRestored,
}: {
	visible: boolean;
	activeSection: SettingsSection;
	onSelectSection: (section: SettingsSection) => void;
	onClose: () => void;
	hostState: HostState;
	onRetryHost: () => void;
	onTextModelStatus: (status: TextModelStatus) => void;
	updateCheck?: import("./lib/ipc/updates").UpdateCheckResult | null;
	installResult?: import("./lib/ipc/updates").UpdateInstallResult | null;
	updateChecking?: boolean;
	updateInstalling?: boolean;
	updateRestarting?: boolean;
	updateNotice?: string;
	updateError?: string;
	autoCheckUpdates?: boolean;
	onToggleAutoCheck?: (enabled: boolean) => void;
	onCheckUpdates?: () => Promise<void> | void;
	onUpdateAndRestart?: () => Promise<void> | void;
	onRestart?: () => Promise<void> | void;
	onUpdateFound?: (version: string | null) => void;
	selectedProjectId: string | null;
	onSelectProject: (project: Project | null) => void;
	citationTarget: CitationTarget | null;
	onClearCitationTarget: () => void;
	onWorkspaceRestored: () => void;
}) {
	const currentVersion =
		hostState.kind === "ready" ? hostState.info.version : "0.2.2";
	const hasUpdate = Boolean(updateCheck?.updateAvailable);

	return (
		<section
			className={visible ? "settings-view" : "settings-view is-hidden"}
			aria-label="Settings"
			aria-hidden={!visible}
			onKeyDown={(event) => {
				if (event.key !== "Escape") return;
				const tag = (event.target as HTMLElement | null)?.tagName;
				if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
				onClose();
			}}
		>
			<aside className="settings-nav" aria-label="Settings sections">
				<button type="button" className="settings-back-btn" onClick={onClose}>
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
						<path d="M19 12H5" />
						<path d="m12 19-7-7 7-7" />
					</svg>
					Back to chat
				</button>
				<h2 className="settings-nav-title">
					<WorkspaceMark />
					Settings
				</h2>
				<nav className="settings-nav-groups">
					{navGroups.map((group) => (
						<div key={group.group} className="settings-nav-group">
							<span className="settings-group-label">{group.group}</span>
							<div className="settings-nav-list">
								{group.items.map((section) => (
									<button
										key={section.id}
										type="button"
										className="settings-nav-item"
										aria-current={
											activeSection === section.id ? "page" : undefined
										}
										onClick={() => onSelectSection(section.id)}
									>
										{sectionIcon(section.id)}
										<span>{section.label}</span>
										{section.id === "updates" && hasUpdate && (
											<span className="settings-nav-badge">
												v{updateCheck?.latestVersion}
											</span>
										)}
									</button>
								))}
							</div>
						</div>
					))}
				</nav>
				<div className="settings-nav-footer">
					<span className="settings-version-tag">qevu v{currentVersion}</span>
				</div>
			</aside>
			<div className="settings-main">
				<div
					className={
						activeSection === "general"
							? "settings-panel"
							: "settings-panel is-hidden"
					}
				>
					<header className="settings-panel-header">
						<span className="settings-panel-eyebrow">Workspace</span>
						<h3>General</h3>
						<p>Appearance, local data, and desktop runtime controls.</p>
					</header>
					<div className="settings-general-pills">
						<span className="settings-chip">Local inference</span>
						<span className="settings-chip">No telemetry</span>
						<span className="settings-chip">
							{hostState.kind === "ready"
								? `${hostState.info.platform} (${hostState.info.arch})`
								: "Desktop Native"}
						</span>
					</div>
					<div className="settings-card">
						<h4>Appearance</h4>
						<p>Follow your system appearance or choose a theme for Qevu.</p>
						<AppearanceSettings />
					</div>
					<div className="settings-card">
						<div className="settings-card-split">
							<div>
								<h4>Desktop runtime</h4>
								<output className="app-version-pill">
									{hostState.kind === "loading" && "Reading desktop version…"}
									{hostState.kind === "ready" &&
										`${hostState.info.productName} ${hostState.info.version} · ${hostState.info.platform} (${hostState.info.arch})`}
									{hostState.kind === "error" &&
										"Couldn’t read the desktop version."}
								</output>
							</div>
							<div className="settings-card-actions">
								{hostState.kind === "error" && (
									<button type="button" onClick={onRetryHost}>
										Try again
									</button>
								)}
								<button
									type="button"
									onClick={() => void (onRestart ? onRestart() : restartApp())}
								>
									Restart app
								</button>
							</div>
						</div>
					</div>
					<div className="settings-card">
						<h4>Local data and network access</h4>
						<p>
							Conversations, project indexes, and personal memory are stored
							locally under your user profile. Model downloads, optional web
							retrieval, and release checks use the network.
						</p>
					</div>
				</div>
				<div
					className={
						activeSection === "models"
							? "settings-panel"
							: "settings-panel is-hidden"
					}
				>
					<header className="settings-panel-header">
						<span className="settings-panel-eyebrow">Workspace</span>
						<h3>Local models</h3>
						<p>
							Manage pinned GGUF artifacts for offline chat and optional vision
							understanding. Active downloads keep running if you return to
							chat.
						</p>
					</header>
					<div className="settings-card">
						<ModelManager onTextStatus={onTextModelStatus} />
					</div>
				</div>
				{activeSection === "projects" && (
					<div className="settings-panel">
						<header className="settings-panel-header">
							<span className="settings-panel-eyebrow">Workspace</span>
							<h3>Projects &amp; sources</h3>
							<p>
								Index local documents for grounded replies with verified page
								and line citations.
							</p>
						</header>
						<div className="settings-card">
							<Projects
								selectedProjectId={selectedProjectId}
								onSelectProject={onSelectProject}
								citationTarget={citationTarget}
								onClearCitationTarget={onClearCitationTarget}
							/>
						</div>
					</div>
				)}
				{activeSection === "tools" && (
					<div className="settings-panel">
						<header className="settings-panel-header">
							<span className="settings-panel-eyebrow">Capabilities</span>
							<h3>Tools &amp; permissions</h3>
							<p>
								Approve deterministic local tools and control individual
								read-only file access.
							</p>
						</header>
						<div className="settings-card">
							<ToolsPanel />
						</div>
					</div>
				)}
				{activeSection === "voice" && (
					<div className="settings-panel">
						<header className="settings-panel-header">
							<span className="settings-panel-eyebrow">Capabilities</span>
							<h3>Voice (offline)</h3>
							<p>
								Push-to-talk local audio capture and speech synthesis with zero
								cloud fallback.
							</p>
						</header>
						<div className="settings-card">
							<VoicePanel />
						</div>
					</div>
				)}
				{activeSection === "web" && (
					<div className="settings-panel">
						<header className="settings-panel-header">
							<span className="settings-panel-eyebrow">Capabilities</span>
							<h3>Web retrieval</h3>
							<p>
								Optional web search and sanitized URL reading. Off by default
								and confirmed before every connection.
							</p>
						</header>
						<div className="settings-card">
							<WebPanel />
						</div>
					</div>
				)}
				{activeSection === "backup" && (
					<div className="settings-panel">
						<header className="settings-panel-header">
							<span className="settings-panel-eyebrow">System</span>
							<h3>Backup &amp; recovery</h3>
							<p>
								Export encrypted workspace archives (Argon2id +
								XChaCha20-Poly1305) or restore safely from disk.
							</p>
						</header>
						<div className="settings-card">
							<BackupPanel onRestored={onWorkspaceRestored} />
						</div>
					</div>
				)}
				{activeSection === "updates" && (
					<div className="settings-panel">
						<header className="settings-panel-header">
							<span className="settings-panel-eyebrow">System</span>
							<h3>Updates &amp; restart</h3>
							<p>
								Auto-detect new GitHub Releases, verify SHA-256 checksums, and
								update and restart in one click.
							</p>
						</header>
						<div className="settings-card">
							<UpdatesPanel
								currentVersion={currentVersion}
								checkResult={updateCheck}
								installResult={installResult}
								checking={updateChecking}
								updating={updateInstalling}
								restarting={updateRestarting}
								notice={updateNotice}
								error={updateError}
								autoCheck={autoCheckUpdates}
								onToggleAutoCheck={onToggleAutoCheck}
								onCheckUpdates={onCheckUpdates}
								onUpdateAndRestart={onUpdateAndRestart}
								onRestart={onRestart}
								onUpdateFound={onUpdateFound}
							/>
						</div>
					</div>
				)}
			</div>
		</section>
	);
}

/**
 * [INPUT]: Active section selection, host metadata, project selection callbacks, and model/update status listeners.
 * [OUTPUT]: Responsive settings console with page shortcuts, keyboard navigation, grouped panels, and persistent model management.
 * [POS]: Isolates configuration, downloads, tools, backups, voice, web retrieval, and updates from the chat workspace.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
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
import "./settings-workspace.css";
import "./settings-console.css";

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

const summaries: Record<SettingsSection, string> = {
	general: "Make Qevu feel at home on this device.",
	models:
		"Manage the files Qevu uses for offline chat and image input. Downloads continue when you return to chat.",
	projects:
		"Give a conversation its own collection of documents. Answers can cite the pages and lines that informed them.",
	tools:
		"Choose which files Qevu can read and review each tool action before it runs.",
	voice:
		"Dictate and listen on this device. Voice never falls back to a cloud service.",
	web: "Search for sources or read a page. Qevu asks before connecting and never sends your chat history.",
	backup:
		"Save an encrypted copy of your workspace or recover one from this device.",
	updates: "Check for a Qevu release and choose when to restart.",
};

const settingsTopics: Record<
	SettingsSection,
	{ label: string; terms: string }
> = {
	general: {
		label: "This device",
		terms: "theme appearance light dark privacy storage about version",
	},
	models: {
		label: "Model files",
		terms: "download import gguf gemma vision projector image inference",
	},
	projects: {
		label: "Local sources",
		terms: "documents files citations indexing project library",
	},
	tools: {
		label: "Read-only grants",
		terms: "file access permissions approve revoke calculator date timezone",
	},
	voice: {
		label: "Offline audio",
		terms: "mic microphone speech dictation audio transcript read aloud tts",
	},
	web: {
		label: "Ask before connecting",
		terms: "internet network search provider url fetch page citations",
	},
	backup: {
		label: "Encrypted archives",
		terms: "export restore recovery database passphrase qvbak",
	},
	updates: {
		label: "Release controls",
		terms: "version latest restart github automatic launch upgrade check",
	},
};

const sectionGuides: Record<
	SettingsSection,
	{ noteTitle: string; note: string; jumps: readonly [string, string][] }
> = {
	general: {
		noteTitle: "Stored on this device",
		note: "Nothing here requires a Qevu account. Network features have their own controls.",
		jumps: [
			["settings-appearance-heading", "Theme"],
			["settings-privacy-heading", "Privacy"],
			["settings-runtime-heading", "Desktop runtime"],
		],
	},
	models: {
		noteTitle: "Inference stays local",
		note: "Install the text model for chat. Add the optional projector only if you want to use images.",
		jumps: [
			["model-text", "Text model"],
			["model-projector", "Image projector"],
		],
	},
	projects: {
		noteTitle: "A library per project",
		note: "Keep reference files together. Changing the active project changes which sources are available to your chat.",
		jumps: [
			["projects-title", "Project library"],
			["settings-active-project-heading", "Active project"],
		],
	},
	tools: {
		noteTitle: "Review before running",
		note: "File grants are read-only. You can revoke one here without deleting the original file.",
		jumps: [
			["settings-file-access-heading", "File grants"],
			["settings-run-tool-heading", "Tool runner"],
		],
	},
	voice: {
		noteTitle: "No cloud fallback",
		note: "Qevu uses your device for voice. Microphone access is only needed when you choose to record.",
		jumps: [
			["settings-voice-input-heading", "Dictation"],
			["settings-voice-output-heading", "Read aloud"],
		],
	},
	web: {
		noteTitle: "A separate network request",
		note: "Search sends your query. The page reader requests the URL. Neither includes your chat history.",
		jumps: [
			["settings-web-search-heading", "Web search"],
			["settings-web-page-heading", "Page reader"],
		],
	},
	backup: {
		noteTitle: "Keep your passphrase",
		note: "Save the passphrase somewhere separate from your archive. Qevu cannot recover it for you.",
		jumps: [
			["settings-export-heading", "Create backup"],
			["settings-restore-heading", "Restore backup"],
		],
	},
	updates: {
		noteTitle: "Restart on your terms",
		note: "A check only looks for a release. Installing an update or restarting is a separate action.",
		jumps: [
			["settings-installed-heading", "Installed version"],
			["settings-check-on-launch", "Launch preferences"],
		],
	},
};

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
		hostState.kind === "ready"
			? hostState.info.version
			: updateCheck?.currentVersion;
	const group = navGroups.find((item) =>
		item.items.some((section) => section.id === activeSection),
	);
	const title = group?.items.find(
		(section) => section.id === activeSection,
	)?.label;
	const [settingsQuery, setSettingsQuery] = useState("");
	const words = settingsQuery
		.toLocaleLowerCase()
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	const filteredGroups = navGroups
		.map((entry) => ({
			...entry,
			items: entry.items.filter(({ id, label }) => {
				const searchable =
					`${entry.group} ${label} ${settingsTopics[id].terms}`.toLocaleLowerCase();
				return words.every((word) => searchable.includes(word));
			}),
		}))
		.filter((entry) => entry.items.length > 0);
	const firstMatch = filteredGroups[0]?.items[0];
	const heading = useRef<HTMLHeadingElement>(null);
	const pane = useRef<HTMLDivElement>(null);

	useLayoutEffect(() => {
		if (
			!visible ||
			!heading.current ||
			!pane.current ||
			heading.current.id !== `settings-title-${activeSection}`
		)
			return;
		// Move both keyboard focus and the independent pane's scroll position.
		// The compact navigator is a native select; leave focus there for arrow-key changes.
		if (document.activeElement?.id !== "settings-section-select") {
			heading.current.focus({ preventScroll: true });
		}
		pane.current.scrollTop = 0;
	}, [visible, activeSection]);

	function navigate(section: SettingsSection) {
		setSettingsQuery("");
		if (section === activeSection) {
			heading.current?.focus({ preventScroll: true });
		} else {
			onSelectSection(section);
		}
	}

	function close() {
		setSettingsQuery("");
		onClose();
	}

	const hasUpdate = Boolean(updateCheck?.updateAvailable);
	const guide = sectionGuides[activeSection];
	const jumps = guide.jumps.filter(
		([id]) => id !== "settings-check-on-launch" || onToggleAutoCheck,
	);

	function focusSetting(id: string) {
		const element = document.getElementById(id);
		if (element && pane.current?.contains(element)) {
			element.scrollIntoView?.({ block: "start" });
			element.focus({ preventScroll: true });
		}
	}

	return (
		<section
			className={visible ? "settings-view" : "settings-view is-hidden"}
			aria-label="Settings"
			aria-hidden={!visible}
			onKeyDown={(event) => {
				if (event.key !== "Escape") return;
				const tag = (event.target as HTMLElement | null)?.tagName;
				if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
				close();
			}}
		>
			<aside className="settings-nav" aria-label="Settings sections">
				<button type="button" className="settings-back-btn" onClick={close}>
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
				<div className="settings-nav-brand">
					<div className="settings-nav-emblem" aria-hidden="true">
						<span />
					</div>
					<div>
						<span className="settings-brand-name">QEVU DESKTOP</span>
						<h2 className="settings-nav-title">Settings</h2>
					</div>
				</div>
				<div className="settings-compact-nav">
					<label htmlFor="settings-section-select">Settings section</label>
					<select
						id="settings-section-select"
						value={activeSection}
						onChange={(event) =>
							navigate(event.target.value as SettingsSection)
						}
					>
						{navGroups.map((group) => (
							<optgroup key={group.group} label={group.group}>
								{group.items.map((item) => (
									<option key={item.id} value={item.id}>
										{item.label}
									</option>
								))}
							</optgroup>
						))}
					</select>
				</div>
				<form
					className="settings-find"
					aria-label="Settings search"
					onSubmit={(event) => {
						event.preventDefault();
						if (firstMatch) navigate(firstMatch.id);
					}}
				>
					<label htmlFor="settings-find-query" className="sr-only">
						Find a setting
					</label>
					<svg
						width="15"
						height="15"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.8"
						aria-hidden="true"
					>
						<circle cx="10" cy="10" r="6" />
						<path d="m14.5 14.5 5 5" />
					</svg>
					<input
						id="settings-find-query"
						type="search"
						placeholder="Find a setting"
						value={settingsQuery}
						onChange={(event) => setSettingsQuery(event.currentTarget.value)}
						onKeyDown={(event) => {
							if (event.key === "Escape" && settingsQuery) {
								event.preventDefault();
								event.stopPropagation();
								setSettingsQuery("");
							}
						}}
					/>
				</form>
				<nav
					aria-label="Settings navigation"
					className="settings-nav-groups"
					data-searching={words.length > 0}
				>
					{!firstMatch && (
						<p className="settings-find-empty" role="status">
							No matching settings. Try “theme”, “backup”, or “voice”.
						</p>
					)}
					{filteredGroups.map((group) => (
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
										onClick={() => navigate(section.id)}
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
					<span className="settings-footer-indicator" aria-hidden="true" />
					<span>On-device workspace</span>
					<span className="settings-version-tag">
						{currentVersion ? `v${currentVersion}` : "Desktop"}
					</span>
				</div>
			</aside>
			<div className="settings-main" data-section={activeSection} ref={pane}>
				<div className="settings-panel">
					<header className="settings-panel-header">
						<span className="settings-panel-eyebrow">
							Settings <span aria-hidden="true">/</span> {group?.group}
						</span>
						<div className="settings-title-row">
							<div className="settings-section-icon" aria-hidden="true">
								{sectionIcon(activeSection)}
							</div>
							<h3
								id={`settings-title-${activeSection}`}
								ref={heading}
								tabIndex={-1}
							>
								{title}
							</h3>
						</div>
						<p>{summaries[activeSection]}</p>
						<span className="settings-context-tag">
							{settingsTopics[activeSection].label}
						</span>
					</header>

					<div className="settings-focus-rail">
						<nav aria-label="On this page">
							<h4>On this page</h4>
							{jumps.map(([id, label]) => (
								<button key={id} type="button" onClick={() => focusSetting(id)}>
									<span>{label}</span>
									<svg
										width="12"
										height="12"
										viewBox="0 0 12 12"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.4"
										strokeLinecap="round"
										strokeLinejoin="round"
										aria-hidden="true"
									>
										<path d="M3 3l6 6M5 9h4V5" />
									</svg>
								</button>
							))}
						</nav>
						<div className="settings-focus-note">
							<span aria-hidden="true">{sectionIcon(activeSection)}</span>
							<h4>{guide.noteTitle}</h4>
							<p>{guide.note}</p>
						</div>
					</div>

					<div
						className="settings-card settings-general"
						hidden={activeSection !== "general"}
					>
						<section className="pref-group" aria-label="Theme preferences">
							<div className="pref-copy">
								<h4 id="settings-appearance-heading" tabIndex={-1}>
									Appearance
								</h4>
								<p>Choose a look, or let Qevu follow your system.</p>
							</div>
							<AppearanceSettings />
						</section>
						<section
							className="pref-group"
							aria-label="Local data and network access"
						>
							<h4 id="settings-privacy-heading" tabIndex={-1}>
								Privacy on this device
							</h4>
							<div className="pref-row">
								<div className="pref-copy">
									<h5>Local storage</h5>
									<p>
										Your conversations, personal memory, and project indexes
										stay under your user profile.
									</p>
								</div>
							</div>
							<div className="pref-row">
								<div className="pref-copy">
									<h5>Network access</h5>
									<p>
										Model downloads, web retrieval, and release checks can
										connect to the internet.
									</p>
								</div>
								<button type="button" onClick={() => onSelectSection("web")}>
									Web settings
								</button>
							</div>
						</section>
						<section className="pref-group" aria-label="Desktop runtime">
							<h4 id="settings-runtime-heading" tabIndex={-1}>
								About Qevu
							</h4>
							<div className="pref-row">
								<div className="pref-copy">
									<h5>Desktop runtime</h5>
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
										disabled={updateRestarting || updateInstalling}
										onClick={() =>
											void (onRestart ? onRestart() : restartApp())
										}
									>
										{updateRestarting ? "Restarting…" : "Restart app"}
									</button>
								</div>
							</div>
						</section>
					</div>
					<div className="settings-card" hidden={activeSection !== "models"}>
						<ModelManager onTextStatus={onTextModelStatus} />
					</div>
					{activeSection === "projects" && (
						<div className="settings-card">
							<Projects
								selectedProjectId={selectedProjectId}
								onSelectProject={onSelectProject}
								citationTarget={citationTarget}
								onClearCitationTarget={onClearCitationTarget}
							/>
						</div>
					)}
					{activeSection === "tools" && (
						<div className="settings-card">
							<ToolsPanel />
						</div>
					)}
					{visible && activeSection === "voice" && (
						<div className="settings-card">
							<VoicePanel />
						</div>
					)}
					{activeSection === "web" && (
						<div className="settings-card">
							<WebPanel />
						</div>
					)}
					{activeSection === "backup" && (
						<div className="settings-card">
							<BackupPanel onRestored={onWorkspaceRestored} />
						</div>
					)}
					{activeSection === "updates" && (
						<div className="settings-card">
							<UpdatesPanel
								currentVersion={currentVersion ?? ""}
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
					)}
				</div>
			</div>
		</section>
	);
}

/**
 * [INPUT]: App owns routing, desktop metadata, project scope, preferences and update operations.
 * [OUTPUT]: SettingsPage exposes grouped navigation, keyboard access, capability introductions and a modelsContent slot.
 * [POS]: Settings owns page headings and focus. Appearance and the model library stay mounted across routes.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
	type KeyboardEvent,
	type ReactNode,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import icon from "../src-tauri/icons/icon.png";
import { AudioLinesIcon } from "./AudioLinesIcon";
import { BackupPanel } from "./BackupPanel";
import type { AppInfo } from "./lib/ipc/app-info";
import type { Project } from "./lib/ipc/projects";
import type { UpdateCheckResult, UpdateInstallResult } from "./lib/ipc/updates";
import { ModelManager, type TextModelStatus } from "./ModelManager";
import { type CitationTarget, Projects } from "./Projects";
import { ChatSettings } from "./settings/ChatSettings";
import { GeneralSettings } from "./settings/GeneralSettings";
import { type PreferenceProps, Preferences } from "./settings/Preferences";
import { ToolsPanel } from "./ToolsPanel";
import { Button, SettingsGroup, SettingsRow } from "./ui/primitives";
import { UpdatesPanel } from "./UpdatesPanel";
import { VoicePanel } from "./VoicePanel";
import { WebPanel } from "./WebPanel";
import "./settings-page.css";

export type {
	PreferenceProps,
	SettingsPreferences,
} from "./settings/Preferences";

const navGroups = [
	{
		group: "Workspace",
		items: [
			{
				id: "general",
				label: "General",
				path: "M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10M7 4v4h4V4zM13 10v4h4v-4zM7 16v4h4v-4z",
			},
			{
				id: "appearance",
				label: "Appearance",
				path: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 0v18",
			},
			{
				id: "chat",
				label: "Chat",
				path: "M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H10l-5 3v-3a3 3 0 0 1-2-3V7a3 3 0 0 1 3-3ZM8 9h8M8 13h5",
			},
		],
	},
	{
		group: "Models & capabilities",
		items: [
			{
				id: "models",
				label: "Local models",
				path: "M3 8l9-5 9 5-9 5zM3 12l9 5 9-5M3 16l9 5 9-5",
			},
			{
				id: "voice",
				label: "Voice (offline)",
				purpose: "Try dictation and listen to text read aloud on this device.",
				path: "",
			},
			{
				id: "web",
				label: "Web retrieval",
				purpose:
					"Search the web or read a public page with your approval for each connection.",
				path: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 0q-8 10 0 20 8-10 0-20ZM2 12h20",
			},
		],
	},
	{
		group: "System",
		items: [
			{
				id: "data",
				label: "Data & privacy",
				path: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
			},
			{
				id: "updates",
				label: "Updates & restart",
				path: "M21 12a9 9 0 1 1-9-9c3 0 5 1 9 5M21 3v5h-5",
			},
			{
				id: "about",
				label: "About",
				path: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20ZM12 11v6m0-10v.5",
			},
		],
	},
] as const;

type Destination = (typeof navGroups)[number]["items"][number];
export type SettingsSection =
	| Destination["id"]
	| "backup"
	| "projects"
	| "tools";

type HostState =
	| { kind: "loading" }
	| { kind: "ready"; info: AppInfo }
	| { kind: "error" };

export interface SettingsPageProps extends PreferenceProps {
	visible: boolean;
	activeSection: SettingsSection;
	onSelectSection: (section: SettingsSection) => void;
	onClose: () => void;
	hostState: HostState;
	onRetryHost: () => void;
	modelsContent?: ReactNode;
	onTextModelStatus?: (status: TextModelStatus) => void;
	onMemoryChange?: (enabled: boolean) => void;
	updateCheck?: UpdateCheckResult | null;
	installResult?: UpdateInstallResult | null;
	updateChecking?: boolean;
	updateInstalling?: boolean;
	updateRestarting?: boolean;
	updateNotice?: string;
	updateError?: string;
	onCheckUpdates?: () => Promise<void> | void;
	onUpdateAndRestart?: () => Promise<void> | void;
	onRestart?: () => Promise<void> | void;
	onUpdateFound?: (version: string | null) => void;
	selectedProjectId: string | null;
	onSelectProject: (project: Project | null) => void;
	onOpenProjects?: () => void;
	citationTarget: CitationTarget | null;
	onClearCitationTarget: () => void;
	onWorkspaceRestored: () => void;
}

function moveFocus(event: KeyboardEvent<HTMLElement>) {
	const items = Array.from(event.currentTarget.querySelectorAll("button"));
	if (!(event.target instanceof HTMLButtonElement)) return;
	const index = items.indexOf(event.target);
	if (index < 0) return;
	let next: number;
	switch (event.key) {
		case "Home":
			next = 0;
			break;
		case "End":
			next = items.length - 1;
			break;
		case "ArrowDown":
			next = (index + 1) % items.length;
			break;
		case "ArrowUp":
			next = (index + items.length - 1) % items.length;
			break;
		default:
			return;
	}
	event.preventDefault();
	items[next].focus();
}

function compact() {
	return window.matchMedia?.("(max-width: 46rem)").matches;
}

export function SettingsPage(props: SettingsPageProps) {
	const {
		visible,
		activeSection,
		onSelectSection,
		onClose,
		hostState,
		updateCheck,
	} = props;
	const section =
		activeSection === "backup"
			? "data"
			: activeSection === "projects" || activeSection === "tools"
				? "general"
				: activeSection;
	const destination = navGroups
		.flatMap<Destination>((group) => group.items)
		.find((item) => item.id === section);
	const purpose =
		destination && "purpose" in destination ? destination.purpose : null;
	const [compactPane, setCompactPane] = useState<"index" | "detail" | null>(
		null,
	);
	const pane = compactPane ?? (section === "general" ? "index" : "detail");
	const selectedRef = useRef<HTMLButtonElement>(null);
	const detailRef = useRef<HTMLDivElement>(null);

	function open(destination: SettingsSection) {
		setCompactPane("detail");
		onSelectSection(destination);
	}

	useLayoutEffect(() => {
		if (!visible) {
			setCompactPane(null);
			return;
		}
		if (compact() && pane === "index") {
			selectedRef.current?.focus();
		} else if (detailRef.current) {
			detailRef.current.scrollTop = 0;
			detailRef.current
				.querySelector<HTMLElement>(`#settings-title-${section}`)
				?.focus({ preventScroll: true });
		}
	}, [visible, section, pane]);

	const info = hostState.kind === "ready" ? hostState.info : null;
	return (
		<section
			className={
				visible
					? "settings-view qv-settings"
					: "settings-view qv-settings is-hidden"
			}
			data-pane={pane}
			aria-label="Settings"
			aria-hidden={!visible}
			onKeyDown={(event) => {
				if (event.key !== "Escape" || event.defaultPrevented) return;
				if (
					(event.target as HTMLElement).matches(
						"input, textarea, select, [contenteditable=true]",
					)
				)
					return;
				event.preventDefault();
				if (pane === "detail" && compact()) setCompactPane("index");
				else onClose();
			}}
		>
			<aside className="qv-settings-index">
				<h2>Settings</h2>
				<nav aria-label="Settings sections" onKeyDown={moveFocus}>
					{navGroups.map((group) => (
						<div key={group.group} className="qv-settings-group">
							<h3>{group.group}</h3>
							{group.items.map((item) => (
								<Button
									key={item.id}
									variant="quiet"
									className="settings-nav-item"
									data-section={item.id}
									ref={section === item.id ? selectedRef : undefined}
									aria-current={section === item.id ? "page" : undefined}
									onClick={() => open(item.id)}
								>
									{item.id === "voice" ? (
										<AudioLinesIcon size={16} />
									) : (
										<svg
											width="16"
											height="16"
											viewBox="0 0 24 24"
											fill="none"
											stroke="currentColor"
											strokeWidth="1.8"
											strokeLinecap="round"
											strokeLinejoin="round"
											aria-hidden="true"
										>
											<path d={item.path} />
										</svg>
									)}
									<span>{item.label}</span>
									{item.id === "updates" && updateCheck?.updateAvailable && (
										<small>v{updateCheck.latestVersion}</small>
									)}
								</Button>
							))}
						</div>
					))}
				</nav>
			</aside>
			<div className="qv-settings-detail" ref={detailRef}>
				<div
					className={
						purpose ? "settings-panel qv-capability-page" : "settings-panel"
					}
					data-section={section}
				>
					<Button
						variant="quiet"
						className="qv-settings-up"
						onClick={() => setCompactPane("index")}
					>
						<span aria-hidden="true">‹</span> All settings
					</Button>
					<h3
						id={`settings-title-${section}`}
						tabIndex={-1}
						className="qv-settings-title"
						aria-describedby={purpose ? "settings-purpose" : undefined}
					>
						{destination?.label}
					</h3>
					{purpose && (
						<p id="settings-purpose" className="qv-capability-purpose">
							{purpose}
						</p>
					)}
					<Preferences
						section={section}
						preferences={props.preferences}
						onSavePreferences={props.onSavePreferences}
						preferencesError={props.preferencesError}
						onRetryPreferences={props.onRetryPreferences}
						autoCheckUpdates={props.autoCheckUpdates}
						onToggleAutoCheck={props.onToggleAutoCheck}
					/>
					<div hidden={section !== "models"} className="qv-settings-models">
						{props.modelsContent ?? (
							<ModelManager onTextStatus={props.onTextModelStatus} />
						)}
					</div>
					{visible && section === "general" && (
						<GeneralSettings
							selectedProjectId={props.selectedProjectId}
							onSelectProject={props.onSelectProject}
							onOpenProjects={() =>
								props.onOpenProjects ? props.onOpenProjects() : open("projects")
							}
						/>
					)}
					{visible && section === "chat" && (
						<ChatSettings
							onOpenModels={() => open("models")}
							onMemoryChange={props.onMemoryChange}
						/>
					)}
					{visible && activeSection === "projects" && (
						<div className="qv-settings-body">
							<Projects
								selectedProjectId={props.selectedProjectId}
								onSelectProject={props.onSelectProject}
								citationTarget={props.citationTarget}
								onClearCitationTarget={props.onClearCitationTarget}
							/>
						</div>
					)}
					{visible && activeSection === "tools" && <ToolsPanel />}
					{visible && section === "voice" && <VoicePanel />}
					{visible && section === "web" && <WebPanel />}
					{visible && section === "data" && (
						<BackupPanel onRestored={props.onWorkspaceRestored} />
					)}
					{visible && section === "updates" && (
						<UpdatesPanel
							currentVersion={info?.version ?? updateCheck?.currentVersion}
							checkResult={updateCheck}
							installResult={props.installResult}
							checking={props.updateChecking}
							updating={props.updateInstalling}
							restarting={props.updateRestarting}
							notice={props.updateNotice}
							error={props.updateError}
							onCheckUpdates={props.onCheckUpdates}
							onUpdateAndRestart={props.onUpdateAndRestart}
							onRestart={props.onRestart}
							onUpdateFound={props.onUpdateFound}
						/>
					)}
					<div hidden={section !== "about"}>
						<div className="qv-about">
							<img src={icon} alt="" width="76" height="76" />
							<div>
								<strong>qevu</strong>
								<p className="qv-description">
									Private conversations with models on your device.
								</p>
							</div>
						</div>
						<SettingsGroup title="Desktop app">
							<SettingsRow label="Installed version">
								<output>
									{hostState.kind === "loading" && "Reading app details…"}
									{info &&
										`${info.productName} ${info.version} · ${info.platform} (${info.arch})`}
									{hostState.kind === "error" && "Couldn’t read app details."}
								</output>
								{hostState.kind === "error" && (
									<Button onClick={props.onRetryHost}>Try again</Button>
								)}
							</SettingsRow>
							<SettingsRow
								label="Software updates"
								description={
									updateCheck?.updateAvailable
										? `Version ${updateCheck.latestVersion} is available.`
										: undefined
								}
							>
								<Button onClick={() => open("updates")}>
									Updates & restart
								</Button>
							</SettingsRow>
						</SettingsGroup>
					</div>
				</div>
			</div>
		</section>
	);
}

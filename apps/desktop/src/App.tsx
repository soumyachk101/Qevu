/**
 * [INPUT]: Chat workspace, SettingsPage, local model status, auto update detection, and host metadata.
 * [OUTPUT]: Root desktop shell switches between chat and Settings, restoring the chat opener’s keyboard focus.
 * [POS]: Top-level desktop view controller; coordinates auto update checks and unified Update & Restart across Chat and Settings.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Chat } from "./Chat";
import { type AppInfo, readAppInfo } from "./lib/ipc/app-info";
import type { VerifiedCitation } from "./lib/ipc/chat";
import type { Project } from "./lib/ipc/projects";
import {
	checkAppUpdates,
	installAppUpdate,
	restartApp,
	type UpdateCheckResult,
	type UpdateInstallResult,
} from "./lib/ipc/updates";
import type { TextModelStatus } from "./ModelManager";
import type { CitationTarget } from "./Projects";
import { SettingsPage, type SettingsSection } from "./SettingsPage";

const AUTO_UPDATE_KEY = "qevu.autoUpdates.v1";

type State =
	| { kind: "loading" }
	| { kind: "ready"; info: AppInfo }
	| { kind: "error" };

function loadAutoCheckPreference(): boolean {
	try {
		return window.localStorage.getItem(AUTO_UPDATE_KEY) !== "false";
	} catch {
		return true;
	}
}

export function App() {
	const [state, setState] = useState<State>({ kind: "loading" });
	const [view, setView] = useState<"chat" | "settings">("chat");
	const [settingsSection, setSettingsSection] =
		useState<SettingsSection>("general");
	const [textModelStatus, setTextModelStatus] =
		useState<TextModelStatus | null>(null);
	const [autoCheckUpdates, setAutoCheckUpdates] = useState(
		loadAutoCheckPreference,
	);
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

	const chatWorkspace = useRef<HTMLDivElement>(null);
	const settingsOpener = useRef<HTMLElement | null>(null);
	const restoreChatFocus = useRef(false);

	const rememberChatFocus = useCallback(() => {
		if (!chatWorkspace.current || restoreChatFocus.current) return;
		const focused = document.activeElement;
		if (
			focused instanceof HTMLElement &&
			chatWorkspace.current.contains(focused)
		) {
			settingsOpener.current = focused;
		}
		restoreChatFocus.current = true;
	}, []);

	const openSettings = useCallback(
		(section: SettingsSection = "general") => {
			rememberChatFocus();
			setSettingsSection(section);
			setView("settings");
		},
		[rememberChatFocus],
	);

	const openCitation = useCallback(
		(citation: VerifiedCitation) => {
			setCitationTarget({
				projectId: citation.projectId,
				documentId: citation.documentId,
				page: citation.page,
				lineStart: citation.lineStart,
				lineEnd: citation.lineEnd,
			});
			openSettings("projects");
		},
		[openSettings],
	);

	useLayoutEffect(() => {
		if (view !== "chat" || !restoreChatFocus.current) return;
		const opener = settingsOpener.current;
		settingsOpener.current = null;
		restoreChatFocus.current = false;
		const workspace = chatWorkspace.current;
		if (opener?.isConnected && workspace?.contains(opener)) {
			opener.focus({ preventScroll: true });
			if (document.activeElement === opener) return;
		}
		workspace?.focus({ preventScroll: true });
	}, [view]);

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
		if (state.kind !== "ready" || !autoCheckUpdates) return;
		let active = true;
		void Promise.resolve(checkAppUpdates(true))
			.then((res) => {
				if (!active || !res) return;
				setUpdateCheck(res);
			})
			.catch(() => {});
		return () => {
			active = false;
		};
	}, [state.kind, autoCheckUpdates]);

	const toggleAutoCheck = useCallback((enabled: boolean) => {
		setAutoCheckUpdates(enabled);
		try {
			window.localStorage.setItem(AUTO_UPDATE_KEY, enabled ? "true" : "false");
		} catch {
			// Ignore when browser storage is restricted.
		}
	}, []);

	const handleManualUpdateCheck = useCallback(async () => {
		if (updateChecking || updateInstalling || updateRestarting) return;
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

	const needsModelSetup =
		textModelStatus !== null &&
		textModelStatus !== "ready" &&
		textModelStatus !== "busy";
	const availableUpdate = updateCheck?.updateAvailable
		? updateCheck.latestVersion
		: null;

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
				ref={chatWorkspace}
				tabIndex={-1}
				aria-hidden={view !== "chat"}
			>
				<Chat
					key={workspaceRevision}
					active={view === "chat"}
					selectedProjectId={selectedProject?.id ?? null}
					selectedProjectName={selectedProject?.name ?? null}
					needsModelSetup={needsModelSetup}
					availableUpdate={availableUpdate}
					updateBusy={updateInstalling || updateRestarting}
					onUpdateAndRestart={() => void handleUpdateAndRestart()}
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
				updateCheck={updateCheck}
				installResult={installResult}
				updateChecking={updateChecking}
				updateInstalling={updateInstalling}
				updateRestarting={updateRestarting}
				updateNotice={updateNotice}
				updateError={updateError}
				autoCheckUpdates={autoCheckUpdates}
				onToggleAutoCheck={toggleAutoCheck}
				onCheckUpdates={handleManualUpdateCheck}
				onUpdateAndRestart={handleUpdateAndRestart}
				onRestart={handleRestart}
				selectedProjectId={selectedProject?.id ?? null}
				onSelectProject={setSelectedProject}
				citationTarget={citationTarget}
				onClearCitationTarget={() => setCitationTarget(null)}
				onWorkspaceRestored={() => setWorkspaceRevision((value) => value + 1)}
			/>
		</main>
	);
}

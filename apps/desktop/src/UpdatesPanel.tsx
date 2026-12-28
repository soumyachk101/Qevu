/**
 * [INPUT]: App supplies host version and shared update operations. Standalone callers use the update adapter.
 * [OUTPUT]: Release check status, package details, installation and restart controls.
 * [POS]: SettingsPage owns routing. General owns the launch check preference.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useState } from "react";
import {
	checkAppUpdates,
	installAppUpdate,
	restartApp,
	type UpdateCheckResult,
	type UpdateInstallResult,
} from "./lib/ipc/updates";
import { Button, SettingsGroup, SettingsRow } from "./ui/primitives";

export function UpdatesPanel({
	currentVersion,
	checkResult: controlledCheck,
	installResult: controlledInstall,
	checking: controlledChecking,
	updating: controlledUpdating,
	restarting: controlledRestarting,
	notice: controlledNotice,
	error: controlledError,
	onCheckUpdates,
	onUpdateAndRestart,
	onRestart,
	onUpdateFound,
}: {
	currentVersion?: string;
	checkResult?: UpdateCheckResult | null;
	installResult?: UpdateInstallResult | null;
	checking?: boolean;
	updating?: boolean;
	restarting?: boolean;
	notice?: string;
	error?: string;
	onCheckUpdates?: () => Promise<void> | void;
	onUpdateAndRestart?: () => Promise<void> | void;
	onRestart?: () => Promise<void> | void;
	onUpdateFound?: (version: string | null) => void;
}) {
	const [localChecking, setLocalChecking] = useState(false);
	const [localUpdating, setLocalUpdating] = useState(false);
	const [localRestarting, setLocalRestarting] = useState(false);
	const [localCheck, setLocalCheck] = useState<UpdateCheckResult | null>(null);
	const [localInstall, setLocalInstall] = useState<UpdateInstallResult | null>(
		null,
	);
	const [localError, setLocalError] = useState("");
	const [localNotice, setLocalNotice] = useState("");

	const checkResult =
		controlledCheck !== undefined ? controlledCheck : localCheck;
	const installResult =
		controlledInstall !== undefined ? controlledInstall : localInstall;
	const checking =
		controlledChecking !== undefined ? controlledChecking : localChecking;
	const updating =
		controlledUpdating !== undefined ? controlledUpdating : localUpdating;
	const restarting =
		controlledRestarting !== undefined ? controlledRestarting : localRestarting;
	const notice =
		controlledNotice !== undefined ? controlledNotice : localNotice;
	const error = controlledError !== undefined ? controlledError : localError;

	async function handleCheck() {
		if (onCheckUpdates) {
			await onCheckUpdates();
			return;
		}
		if (localChecking || localUpdating || localRestarting) return;
		setLocalChecking(true);
		setLocalError("");
		setLocalNotice("");
		setLocalInstall(null);
		try {
			const res = await checkAppUpdates();
			setLocalCheck(res);
			onUpdateFound?.(res.updateAvailable ? res.latestVersion : null);
			if (!res.updateAvailable) {
				setLocalNotice(
					res.tag
						? `You are up to date on Qevu v${res.currentVersion}.`
						: "No published GitHub releases were found yet.",
				);
			}
		} catch (err) {
			setLocalError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Couldn’t check for updates.",
			);
		} finally {
			setLocalChecking(false);
		}
	}

	async function handleUpdateAndRestart() {
		if (onUpdateAndRestart) {
			await onUpdateAndRestart();
			return;
		}
		if (!checkResult?.asset || localUpdating || localRestarting) return;
		setLocalUpdating(true);
		setLocalError("");
		setLocalNotice("Downloading and verifying release…");
		try {
			const res = await installAppUpdate(
				checkResult.latestVersion,
				checkResult.asset,
			);
			setLocalInstall(res);
			if (res.requiresRestart) {
				setLocalRestarting(true);
				setLocalNotice(`Installed v${res.version}. Restarting Qevu cleanly…`);
				await restartApp();
			} else {
				setLocalNotice(res.message);
			}
		} catch (err) {
			setLocalRestarting(false);
			setLocalError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Verified update download failed.",
			);
		} finally {
			setLocalUpdating(false);
		}
	}

	async function handleRestart() {
		if (onRestart) {
			await onRestart();
			return;
		}
		if (localRestarting) return;
		setLocalRestarting(true);
		setLocalError("");
		try {
			setLocalNotice("Restarting Qevu cleanly…");
			await restartApp();
		} catch (err) {
			setLocalRestarting(false);
			setLocalError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Couldn’t restart Qevu automatically.",
			);
		}
	}

	const busy = checking || updating || restarting;

	return (
		<section className="updates-panel" aria-label="App updates and restart">
			<SettingsGroup title="Software updates">
				<SettingsRow
					label={
						currentVersion
							? `Installed version ${currentVersion}`
							: "Release check"
					}
					description="Check GitHub for releases for this device."
				>
					<span role="status">
						{checking
							? "Checking…"
							: checkResult?.updateAvailable
								? `v${checkResult.latestVersion} available`
								: !checkResult
									? "Not checked"
									: checkResult.tag
										? "Up to date"
										: "No published releases"}
					</span>
					<Button disabled={busy} onClick={() => void handleCheck()}>
						{checking ? "Checking…" : "Check now"}
					</Button>
				</SettingsRow>
				<SettingsRow
					label="Restart app"
					description="Finish any active conversations before restarting."
				>
					<Button disabled={busy} onClick={() => void handleRestart()}>
						{restarting ? "Restarting…" : "Restart"}
					</Button>
				</SettingsRow>
			</SettingsGroup>

			{notice && (
				<p className="updates-notice" role="status">
					{notice}
				</p>
			)}
			{error && (
				<p className="updates-error" role="alert">
					{error}
				</p>
			)}

			{checkResult?.updateAvailable && (
				<div className="updates-release-card">
					<div className="updates-release-head">
						<div>
							<span className="updates-badge">
								New release v{checkResult.latestVersion}
							</span>
							<h4>{checkResult.title}</h4>
						</div>
						{checkResult.asset && !installResult?.requiresRestart && (
							<Button
								variant="primary"
								disabled={busy}
								onClick={() => void handleUpdateAndRestart()}
							>
								{restarting
									? "Restarting…"
									: updating
										? "Updating…"
										: "Update & Restart"}
							</Button>
						)}
					</div>
					{checkResult.notes && (
						<p className="updates-notes">{checkResult.notes}</p>
					)}
					{checkResult.asset ? (
						<p className="updates-asset-meta">
							<code>{checkResult.asset.name}</code> (
							{(checkResult.asset.bytes / (1024 * 1024)).toFixed(1)} MiB ·
							SHA-256 <code>{checkResult.asset.sha256.slice(0, 12)}…</code>)
						</p>
					) : (
						<p className="updates-asset-meta">
							Release found at <code>{checkResult.releaseUrl}</code> without a
							checksum-verified package for this platform.
						</p>
					)}
				</div>
			)}

			{installResult && !installResult.requiresRestart && (
				<div className="updates-restart-banner">
					<div>
						<strong>Verified installer downloaded</strong>
						<p>{installResult.message}</p>
					</div>
				</div>
			)}
		</section>
	);
}

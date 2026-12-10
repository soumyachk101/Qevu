/**
 * [INPUT]: Host version string, optional shared updater state, and auto-detect/restart callbacks.
 * [OUTPUT]: Installed release, actual check state, launch preference, and verified update actions.
 * [POS]: Mounted in SettingsPage -> Updates & restart; keeps downloads SHA-256 verified before install.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { SettingsNotice } from "./SettingsNotice";
import { useState } from "react";
import {
	checkAppUpdates,
	installAppUpdate,
	restartApp,
	type UpdateCheckResult,
	type UpdateInstallResult,
} from "./lib/ipc/updates";

export function UpdatesPanel({
	currentVersion,
	checkResult: controlledCheck,
	installResult: controlledInstall,
	checking: controlledChecking,
	updating: controlledUpdating,
	restarting: controlledRestarting,
	notice: controlledNotice,
	error: controlledError,
	autoCheck = true,
	onToggleAutoCheck,
	onCheckUpdates,
	onUpdateAndRestart,
	onRestart,
	onUpdateFound,
}: {
	currentVersion: string;
	checkResult?: UpdateCheckResult | null;
	installResult?: UpdateInstallResult | null;
	checking?: boolean;
	updating?: boolean;
	restarting?: boolean;
	notice?: string;
	error?: string;
	autoCheck?: boolean;
	onToggleAutoCheck?: (enabled: boolean) => void;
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
		<section
			className="updates-panel pref-stack"
			aria-label="App updates and restart"
		>
			<div className="pref-group">
				<h4 id="settings-installed-heading" tabIndex={-1}>
					Installed version
				</h4>
				<div className="updates-status-row">
					<div className="updates-version-block">
						<div className="updates-version-heading">
							<h4>
								{currentVersion ? `Qevu v${currentVersion}` : "Qevu desktop"}
							</h4>
							<span
								className={
									checkResult?.updateAvailable
										? "updates-status-pill is-available"
										: "updates-status-pill"
								}
							>
								{checking
									? "Checking…"
									: checkResult?.updateAvailable
										? `v${checkResult.latestVersion} ready`
										: checkResult?.tag
											? "Up to date"
											: checkResult
												? "No published release"
												: "Not checked yet"}
							</span>
						</div>
						<p>
							Verified releases from <code>github.com/soumyachk101/Qevu</code>
						</p>
					</div>
					<div className="updates-primary-actions">
						<button
							type="button"
							disabled={busy}
							onClick={() => void handleCheck()}
						>
							{checking ? "Checking…" : "Check now"}
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void handleRestart()}
						>
							{restarting ? "Restarting…" : "Restart"}
						</button>
					</div>
				</div>
			</div>
			{onToggleAutoCheck && (
				<label className="updates-auto-toggle pref-row">
					<input
						type="checkbox"
						id="settings-check-on-launch"
						checked={autoCheck}
						onChange={(event) => onToggleAutoCheck(event.target.checked)}
					/>
					<span>
						<strong>Check on launch</strong>
						<small>
							Show an update in chat when a new release is available.
						</small>
					</span>
				</label>
			)}

			{notice && <SettingsNotice>{notice}</SettingsNotice>}
			{error && <SettingsNotice kind="error">{error}</SettingsNotice>}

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
							<button
								type="button"
								className="btn-primary"
								disabled={busy}
								onClick={() => void handleUpdateAndRestart()}
							>
								{restarting
									? "Restarting…"
									: updating
										? "Updating…"
										: "Update & Restart"}
							</button>
						)}
					</div>
					{checkResult.notes && (
						<p className="updates-notes">{checkResult.notes}</p>
					)}
					{checkResult.asset ? (
						<p className="updates-asset-meta">
							Verified package: <code>{checkResult.asset.name}</code> (
							{(checkResult.asset.bytes / (1024 * 1024)).toFixed(1)} MB ·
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

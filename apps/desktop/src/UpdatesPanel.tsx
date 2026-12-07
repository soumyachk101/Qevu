/**
 * [INPUT]: Host version string and explicit user actions for update check, verified download, and app restart.
 * [OUTPUT]: Meaningful GitHub release updater UI with SHA-256 verification status and one-click Qevu restart.
 * [POS]: Mounted in SettingsPage -> Updates & restart; keeps external GitHub checks strictly opt-in.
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

export function UpdatesPanel({
	currentVersion,
	onUpdateFound,
}: {
	currentVersion: string;
	onUpdateFound?: (version: string | null) => void;
}) {
	const [checking, setChecking] = useState(false);
	const [installing, setInstalling] = useState(false);
	const [restarting, setRestarting] = useState(false);
	const [checkResult, setCheckResult] = useState<UpdateCheckResult | null>(
		null,
	);
	const [installResult, setInstallResult] =
		useState<UpdateInstallResult | null>(null);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");

	async function handleCheck() {
		if (checking || installing || restarting) return;
		setChecking(true);
		setError("");
		setNotice("");
		setInstallResult(null);
		try {
			const res = await checkAppUpdates();
			setCheckResult(res);
			onUpdateFound?.(res.updateAvailable ? res.latestVersion : null);
			if (!res.updateAvailable) {
				setNotice(
					res.tag
						? `You are up to date on Qevu v${res.currentVersion}.`
						: "No published GitHub releases were found yet.",
				);
			}
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Couldn’t check for updates.",
			);
		} finally {
			setChecking(false);
		}
	}

	async function handleInstall() {
		if (!checkResult?.asset || installing || restarting) return;
		setInstalling(true);
		setError("");
		setNotice("");
		try {
			const res = await installAppUpdate(
				checkResult.latestVersion,
				checkResult.asset,
			);
			setInstallResult(res);
			setNotice(res.message);
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Verified update download failed.",
			);
		} finally {
			setInstalling(false);
		}
	}

	async function handleRestart() {
		if (restarting) return;
		setRestarting(true);
		setError("");
		try {
			setNotice("Restarting Qevu cleanly…");
			await restartApp();
		} catch (err) {
			setRestarting(false);
			setError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Couldn’t restart Qevu automatically.",
			);
		}
	}

	const busy = checking || installing || restarting;

	return (
		<section className="updates-panel" aria-label="App updates and restart">
			<div className="updates-status-row">
				<div>
					<h4>Installed version</h4>
					<p>
						Qevu v{currentVersion} (checks github.com/soumyachk101/Qevu only
						when you ask)
					</p>
				</div>
				<div className="updates-primary-actions">
					<button
						type="button"
						className="btn-primary"
						disabled={busy}
						onClick={() => void handleCheck()}
					>
						{checking ? "Checking…" : "Check for updates"}
					</button>
					<button
						type="button"
						disabled={busy}
						onClick={() => void handleRestart()}
					>
						{restarting ? "Restarting…" : "Restart Qevu"}
					</button>
				</div>
			</div>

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
							<button
								type="button"
								className="btn-primary"
								disabled={busy}
								onClick={() => void handleInstall()}
							>
								{installing ? "Downloading & verifying…" : "Download & verify"}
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

			{installResult?.requiresRestart && (
				<div className="updates-restart-banner">
					<div>
						<strong>Update staged and verified</strong>
						<p>
							SHA-256 matched (<code>{installResult.sha256.slice(0, 12)}…</code>
							). Restart Qevu to run v{installResult.version}.
						</p>
					</div>
					<button
						type="button"
						className="btn-primary"
						disabled={restarting}
						onClick={() => void handleRestart()}
					>
						{restarting ? "Restarting…" : "Restart to finish update"}
					</button>
				</div>
			)}
		</section>
	);
}

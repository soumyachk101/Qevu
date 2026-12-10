/**
 * [INPUT]: Native encrypted backup commands and user-supplied archive names and passphrases.
 * [OUTPUT]: Separate archive creation and staged restore forms, with clear empty and progress states.
 * [POS]: Never logs passphrases or modifies the live workspace before backup verification succeeds.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { SettingsNotice } from "./SettingsNotice";
import { useCallback, useEffect, useState } from "react";
import {
	type BackupEntry,
	exportBackup,
	listBackups,
	restoreBackup,
} from "./lib/ipc/backup";

export function BackupPanel({ onRestored }: { onRestored?: () => void }) {
	const [backups, setBackups] = useState<BackupEntry[]>([]);
	const [archiveName, setArchiveName] = useState("qevu-backup");
	const [exportPassphrase, setExportPassphrase] = useState("");
	const [selectedArchive, setSelectedArchive] = useState("");
	const [restorePassphrase, setRestorePassphrase] = useState("");
	const [operation, setOperation] = useState<"export" | "restore" | null>(null);
	const busy = operation !== null;
	const [inventory, setInventory] = useState<"loading" | "ready" | "error">(
		"loading",
	);
	const [status, setStatus] = useState("");
	const [error, setError] = useState("");

	const refresh = useCallback(async () => {
		try {
			const rows = await listBackups();
			setBackups(rows);
			setInventory("ready");
			setSelectedArchive((prev) =>
				rows.some((r) => r.archiveName === prev)
					? prev
					: (rows[0]?.archiveName ?? ""),
			);
		} catch {
			setInventory("error");
			setError("Couldn’t inspect local backup archives.");
		}
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	async function handleExport(event: React.FormEvent) {
		event.preventDefault();
		if (busy) return;
		setOperation("export");
		setError("");
		setStatus("");
		try {
			const result = await exportBackup(archiveName, exportPassphrase);
			setExportPassphrase("");
			setStatus(
				`Encrypted backup ${result.archiveName} created (weights and secrets excluded).`,
			);
			await refresh();
			setSelectedArchive(result.archiveName);
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Couldn’t create encrypted backup.",
			);
		} finally {
			setOperation(null);
		}
	}

	async function handleRestore(event: React.FormEvent) {
		event.preventDefault();
		if (busy || !selectedArchive) return;
		setOperation("restore");
		setError("");
		setStatus("");
		try {
			const manifest = await restoreBackup(selectedArchive, restorePassphrase);
			setRestorePassphrase("");
			setStatus(
				`Restored workspace from ${selectedArchive} (schema v${manifest.schemaVersion}).`,
			);
			onRestored?.();
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Restore failed; existing workspace was preserved.",
			);
		} finally {
			setOperation(null);
		}
	}

	return (
		<section className="pref-stack" aria-label="Workspace backup and recovery">
			<form className="pref-group pref-form" onSubmit={handleExport}>
				<div className="pref-copy">
					<h4 id="settings-export-heading" tabIndex={-1}>
						Create an archive
					</h4>
					<p>
						Save your workspace with a passphrase. Model weights and secrets are
						not included.
					</p>
				</div>
				<label htmlFor="backup-archive-name">Backup file name</label>
				<input
					id="backup-archive-name"
					type="text"
					value={archiveName}
					disabled={busy}
					onChange={(e) => setArchiveName(e.target.value)}
				/>
				<label htmlFor="backup-export-passphrase">
					Backup passphrase (8+ chars)
				</label>
				<input
					id="backup-export-passphrase"
					autoComplete="new-password"
					type="password"
					value={exportPassphrase}
					disabled={busy}
					onChange={(e) => setExportPassphrase(e.target.value)}
				/>
				<button
					type="submit"
					disabled={busy || !archiveName.trim() || exportPassphrase.length < 8}
				>
					{operation === "export"
						? "Creating backup…"
						: "Create encrypted backup"}
				</button>
			</form>
			<form className="pref-group pref-form" onSubmit={handleRestore}>
				<div className="pref-copy">
					<h4 id="settings-restore-heading" tabIndex={-1}>
						Restore from backup
					</h4>
					<p>Use the passphrase you created the archive with.</p>
					<SettingsNotice kind="warning" live={false}>
						Restoring replaces your current workspace after the archive is
						verified.
					</SettingsNotice>
				</div>
				<label htmlFor="backup-restore-select">Restore archive</label>
				<select
					id="backup-restore-select"
					value={selectedArchive}
					disabled={busy || backups.length === 0}
					onChange={(e) => setSelectedArchive(e.target.value)}
				>
					{backups.length === 0 ? (
						<option value="">
							{inventory === "loading"
								? "Checking archives…"
								: inventory === "error"
									? "Archive list unavailable"
									: "No backups found"}
						</option>
					) : (
						backups.map((entry) => (
							<option key={entry.archiveName} value={entry.archiveName}>
								{entry.archiveName} ({entry.bytes} bytes)
							</option>
						))
					)}
				</select>
				<label htmlFor="backup-restore-passphrase">Restore passphrase</label>
				<input
					id="backup-restore-passphrase"
					autoComplete="off"
					type="password"
					value={restorePassphrase}
					disabled={busy || !selectedArchive}
					onChange={(e) => setRestorePassphrase(e.target.value)}
				/>
				<button
					type="submit"
					disabled={busy || !selectedArchive || restorePassphrase.length < 8}
				>
					{operation === "restore" ? "Restoring…" : "Restore verified backup"}
				</button>
			</form>
			{status && <SettingsNotice kind="success">{status}</SettingsNotice>}
			{error && <SettingsNotice kind="error">{error}</SettingsNotice>}
		</section>
	);
}

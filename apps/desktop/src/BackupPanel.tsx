/**
 * [INPUT]: Native encrypted backup commands and user-supplied archive names and passphrases.
 * [OUTPUT]: Password-protected local workspace export and verified staged restore UI.
 * [POS]: Never logs passphrases or modifies the live workspace before backup verification succeeds.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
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
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState("");
	const [error, setError] = useState("");

	const refresh = useCallback(async () => {
		try {
			const rows = await listBackups();
			setBackups(rows);
			setSelectedArchive((prev) =>
				rows.some((r) => r.archiveName === prev)
					? prev
					: (rows[0]?.archiveName ?? ""),
			);
		} catch {
			setError("Couldn’t inspect local backup archives.");
		}
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	async function handleExport(event: React.FormEvent) {
		event.preventDefault();
		if (busy) return;
		setBusy(true);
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
			setBusy(false);
		}
	}

	async function handleRestore(event: React.FormEvent) {
		event.preventDefault();
		if (busy || !selectedArchive) return;
		setBusy(true);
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
			setBusy(false);
		}
	}

	return (
		<section aria-label="Workspace backup and recovery">
			<h2>Backup &amp; recovery</h2>
			<p>
				Encrypted backups use Argon2id + XChaCha20-Poly1305 and exclude model
				weights and secrets.
			</p>
			<form onSubmit={handleExport}>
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
					type="password"
					value={exportPassphrase}
					disabled={busy}
					onChange={(e) => setExportPassphrase(e.target.value)}
				/>
				<button
					type="submit"
					disabled={busy || !archiveName.trim() || exportPassphrase.length < 8}
				>
					Create encrypted backup
				</button>
			</form>
			<form onSubmit={handleRestore}>
				<label htmlFor="backup-restore-select">Restore archive</label>
				<select
					id="backup-restore-select"
					value={selectedArchive}
					disabled={busy || backups.length === 0}
					onChange={(e) => setSelectedArchive(e.target.value)}
				>
					{backups.length === 0 ? (
						<option value="">No backups found</option>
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
					type="password"
					value={restorePassphrase}
					disabled={busy || !selectedArchive}
					onChange={(e) => setRestorePassphrase(e.target.value)}
				/>
				<button
					type="submit"
					disabled={busy || !selectedArchive || restorePassphrase.length < 8}
				>
					Restore verified backup
				</button>
			</form>
			{status && <p role="status">{status}</p>}
			{error && <p role="alert">{error}</p>}
		</section>
	);
}

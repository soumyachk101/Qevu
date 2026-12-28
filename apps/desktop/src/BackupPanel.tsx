/**
 * [INPUT]: Rust lists local encrypted archives and owns workspace export and verified restore.
 * [OUTPUT]: BackupPanel shows archive usage, creates a new archive and confirms workspace replacement.
 * [POS]: The Data & privacy route notifies App after restore so it can reload workspace state.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useState } from "react";
import {
	type BackupEntry,
	exportBackup,
	listBackups,
	restoreBackup,
} from "./lib/ipc/backup";
import { Button, Select, SettingsGroup, SettingsRow } from "./ui/primitives";

function size(bytes: number) {
	return bytes < 1024
		? `${bytes.toLocaleString()} bytes`
		: bytes < 1024 * 1024
			? `${(bytes / 1024).toFixed(1)} KiB`
			: `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function BackupPanel({ onRestored }: { onRestored?: () => void }) {
	const [backups, setBackups] = useState<BackupEntry[] | null>(null);
	const [archiveName, setArchiveName] = useState("qevu-backup");
	const [exportPassphrase, setExportPassphrase] = useState("");
	const [selectedArchive, setSelectedArchive] = useState("");
	const [restorePassphrase, setRestorePassphrase] = useState("");
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState<"export" | "restore" | null>(null);
	const [status, setStatus] = useState("");
	const [error, setError] = useState("");
	const [readFailed, setReadFailed] = useState(false);

	const refresh = useCallback(async () => {
		setBackups(null);
		setReadFailed(false);
		try {
			const rows = await listBackups();
			setBackups(rows);
			setSelectedArchive((prev) =>
				rows.some((r) => r.archiveName === prev)
					? prev
					: (rows[0]?.archiveName ?? ""),
			);
		} catch {
			setReadFailed(true);
		}
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const name = archiveName.trim();
	const file = name.endsWith(".qvbak") ? name : `${name}.qvbak`;
	const exists = backups?.some(
		(row) => row.archiveName.toLowerCase() === file.toLowerCase(),
	);
	const invalid =
		!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name) ||
		name.includes("..") ||
		file.length > 96;
	const locked = !!busy || !backups;
	const canExport =
		!locked &&
		!confirming &&
		!invalid &&
		!exists &&
		exportPassphrase.length >= 8;
	const canRestore =
		!locked && !!selectedArchive && restorePassphrase.length >= 8;

	async function handleExport(event: React.FormEvent) {
		event.preventDefault();
		if (!canExport) return;
		setBusy("export");
		setError("");
		setStatus("");
		try {
			const result = await exportBackup(name, exportPassphrase);
			setExportPassphrase("");
			setArchiveName("");
			setRestorePassphrase("");
			setStatus(`Encrypted backup ${result.archiveName} created.`);
			setSelectedArchive(result.archiveName);
			await refresh();
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: typeof err === "string"
						? err
						: "Couldn’t create the encrypted backup.",
			);
		} finally {
			setBusy(null);
		}
	}

	async function restore() {
		if (!confirming || !canRestore) return;
		setBusy("restore");
		setError("");
		setStatus("");
		try {
			const manifest = await restoreBackup(selectedArchive, restorePassphrase);
			setRestorePassphrase("");
			setExportPassphrase("");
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
						: "Couldn’t restore this backup. Check the passphrase and try again.",
			);
		} finally {
			setConfirming(false);
			setBusy(null);
		}
	}

	const selected = backups?.find(
		(entry) => entry.archiveName === selectedArchive,
	);
	return (
		<section aria-label="Workspace backup and recovery">
			<SettingsGroup
				title="On this device"
				description="Saved chats, personal memory and project indexes live in the local workspace. Temporary chats stay in memory and are excluded from backups."
			>
				<SettingsRow label="Encrypted backups">
					{readFailed ? (
						<>
							<span role="alert">Couldn’t read local archives.</span>
							<Button onClick={refresh}>Try again</Button>
						</>
					) : !backups ? (
						<span role="status">Reading archives…</span>
					) : backups.length ? (
						<span>
							{backups.length} {backups.length === 1 ? "archive" : "archives"} ·{" "}
							{size(backups.reduce((total, entry) => total + entry.bytes, 0))}
						</span>
					) : (
						<span>No backups yet</span>
					)}
				</SettingsRow>
			</SettingsGroup>
			<SettingsGroup
				title="Create backup"
				description="Keep your passphrase safe. The archive excludes model weights and secrets."
			>
				<form onSubmit={handleExport}>
					<SettingsRow
						label="Backup file name"
						htmlFor="backup-archive-name"
						description={
							exists
								? "Choose a new name to keep the existing archive."
								: name && invalid
									? "Use letters, numbers, hyphens or underscores and a shorter name."
									: "Saved locally as a .qvbak file."
						}
					>
						<input
							id="backup-archive-name"
							type="text"
							value={archiveName}
							maxLength={96}
							disabled={locked || confirming}
							aria-invalid={!!exists || (!!name && invalid)}
							onChange={(e) => setArchiveName(e.target.value)}
						/>
					</SettingsRow>
					<SettingsRow
						label="Backup passphrase"
						htmlFor="backup-export-passphrase"
						description="At least 8 characters."
					>
						<input
							id="backup-export-passphrase"
							type="password"
							autoComplete="new-password"
							value={exportPassphrase}
							disabled={locked || confirming}
							onChange={(e) => setExportPassphrase(e.target.value)}
						/>
					</SettingsRow>
					<div className="qv-settings-actions">
						<Button type="submit" disabled={!canExport}>
							{busy === "export"
								? "Creating backup…"
								: "Create encrypted backup"}
						</Button>
					</div>
				</form>
			</SettingsGroup>
			{!!backups?.length && (
				<SettingsGroup title="Restore workspace">
					<form
						onSubmit={(event) => {
							event.preventDefault();
							if (!canRestore || confirming) return;
							setStatus("");
							setError("");
							setConfirming(true);
						}}
					>
						<SettingsRow
							label="Restore archive"
							htmlFor="backup-restore-select"
							description={
								selected && selected.modifiedAtMs > 0
									? new Date(selected.modifiedAtMs).toLocaleString()
									: undefined
							}
						>
							<Select
								id="backup-restore-select"
								value={selectedArchive}
								disabled={locked || confirming}
								onChange={(e) => {
									setSelectedArchive(e.target.value);
									setRestorePassphrase("");
								}}
							>
								{backups.map((entry) => (
									<option key={entry.archiveName} value={entry.archiveName}>
										{entry.archiveName} ({size(entry.bytes)})
									</option>
								))}
							</Select>
						</SettingsRow>
						<SettingsRow
							label="Restore passphrase"
							htmlFor="backup-restore-passphrase"
						>
							<input
								id="backup-restore-passphrase"
								type="password"
								autoComplete="off"
								value={restorePassphrase}
								disabled={locked || confirming}
								onChange={(e) => setRestorePassphrase(e.target.value)}
							/>
						</SettingsRow>
						{confirming ? (
							<div className="qv-settings-actions">
								<p role="alert">
									Replace your current workspace with {selectedArchive}? Changes
									since this backup will be lost.
								</p>
								<Button disabled={locked} onClick={() => setConfirming(false)}>
									Cancel
								</Button>
								<Button
									variant="destructive"
									disabled={!canRestore}
									onClick={restore}
								>
									{busy === "restore" ? "Restoring…" : "Replace workspace"}
								</Button>
							</div>
						) : (
							<div className="qv-settings-actions">
								<Button type="submit" disabled={!canRestore}>
									Restore verified backup
								</Button>
							</div>
						)}
					</form>
				</SettingsGroup>
			)}
			{status && <p role="status">{status}</p>}
			{error && <p role="alert">{error}</p>}
		</section>
	);
}

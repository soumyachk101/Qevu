/**
 * [INPUT]: The models IPC adapter supplies inventory, command results and transfer progress.
 * [OUTPUT]: Model inventory and installation, with per-file details, transfer progress, and verifiable states.
 * [POS]: Desktop model provisioning view. Each row owns its transfer and cancellation state.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { SettingsNotice } from "./SettingsNotice";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	cancelModel,
	listModels,
	type ModelProgress,
	type ModelRow,
	removeModel,
	transferModel,
} from "./lib/ipc/models";
import "./model-setup.css";

type Action = "download" | "import" | "remove";
export type TextModelStatus = ModelRow["status"]["kind"] | "unavailable";

const textGuidance = {
	missing:
		"To start a chat, download the text model or import the matching GGUF file offline. Qevu asks for permission before downloading.",
	partial:
		"Resume the download to use the bytes already saved, or import the complete GGUF file offline.",
	corrupt:
		"Replace the corrupt text model with a fresh download or import a matching GGUF file.",
	busy: "The text model is in use. Refresh its status when the current operation finishes.",
	ready:
		"Your text model is verified. Open a chat and send your first message.",
};

const errors: Record<string, string> = {
	Busy: "Model files are in use. Try again when the current operation finishes.",
	NoSpace: "There isn’t enough disk space. Free up space and try again.",
	Storage:
		"Couldn’t read or write the model files. Check available space and file permissions.",
	UnsafePath:
		"The selected file or model folder is unsafe. Use a regular local file and folder.",
	DestinationDenied:
		"The download destination was rejected. Import the pinned file instead.",
	Network:
		"The download was interrupted. Check your connection or import the file offline.",
	Timeout:
		"The download timed out. Retry the download or import the file offline.",
	InvalidResponse:
		"The server returned an invalid response. Retry or import the pinned file.",
	Missing: "The file is missing. Select the pinned file or download it again.",
	SizeMismatch:
		"The file size doesn’t match the pinned model. Download again or select the matching GGUF.",
	DigestMismatch:
		"SHA-256 verification failed. Download again or import a matching copy.",
	InvalidManifest:
		"The bundled model manifest is invalid. Check the desktop installation.",
};

function describeError(error: unknown) {
	const code = error instanceof Error ? error.message : String(error);
	return errors[code] ?? "The desktop command failed. Try again.";
}

function size(bytes: number) {
	if (bytes < 1000) return `${bytes} B`;
	if (bytes < 1e6) return `${(bytes / 1e3).toFixed(1)} kB`;
	if (bytes < 1e9) return `${(bytes / 1e6).toFixed(1)} MB`;
	return `${(bytes / 1e9).toFixed(2)} GB`;
}

function statusLabel({ status }: ModelRow) {
	switch (status.kind) {
		case "ready":
			return "Verified";
		case "missing":
			return "Not installed";
		case "partial":
			return `Partial download · ${size(status.bytes)} saved`;
		case "busy":
			return "In use";
		case "corrupt":
			return "Corrupt file";
	}
}

const phases = {
	downloading: "Downloading",
	importing: "Importing",
	verifying: "Verifying SHA-256",
};

function Artifact({
	model,
	refresh,
	inventoryFailed,
}: {
	model: ModelRow;
	refresh: () => Promise<void>;
	inventoryFailed: boolean;
}) {
	const [action, setAction] = useState<Action | "checking" | null>(null);
	const [progress, setProgress] = useState<ModelProgress | null>(null);
	const [cancelling, setCancelling] = useState(false);
	const [message, setMessage] = useState("");
	const current = useRef<symbol | null>(null);
	const { role, status } = model;
	const title = role === "text" ? "Text model" : "Optional projector";

	async function start(next: Action) {
		if (current.current) return;
		const job = Symbol();
		current.current = job;
		setMessage("");
		setProgress(null);
		setCancelling(false);
		setAction(next);
		try {
			if (next === "remove") {
				await removeModel(role);
			} else {
				await transferModel(next, role, (event) => {
					if (current.current === job && event.role === role)
						setProgress(event);
				});
			}
		} catch (error) {
			setMessage(error === "Cancelled" ? "Cancelled." : describeError(error));
		}
		// Retire the channel and pending cancel response before reading the new inventory.
		current.current = Symbol();
		setAction("checking");
		setProgress(null);
		setCancelling(false);
		await refresh();
		current.current = null;
		setAction(null);
	}

	async function cancel() {
		const job = current.current;
		setCancelling(true);
		try {
			await cancelModel(role);
		} catch (error) {
			if (job === current.current) {
				setMessage(describeError(error));
				setCancelling(false);
			}
		}
	}

	const activity =
		action === "checking"
			? "Checking installation…"
			: cancelling
				? "Cancelling…"
				: progress
					? phases[progress.phase]
					: action === "import"
						? "Choose a GGUF file…"
						: action
							? "Awaiting confirmation…"
							: null;
	const disabled = inventoryFailed || status.kind === "busy";
	return (
		<section className="artifact" aria-labelledby={`model-${role}`}>
			<div className="artifact-head">
				<h3 id={`model-${role}`} tabIndex={-1}>
					{title}
				</h3>
				<output
					className={
						inventoryFailed ||
						status.kind === "corrupt" ||
						status.kind === "partial"
							? "model-status-pill is-warning"
							: status.kind === "ready"
								? "model-status-pill is-ready"
								: "model-status-pill"
					}
				>
					{activity ??
						(inventoryFailed ? "Status unavailable" : statusLabel(model))}
					{message && ` · ${message}`}
				</output>
			</div>
			{role === "text" && !action && !inventoryFailed && (
				<p className="model-setup-guidance">{textGuidance[status.kind]}</p>
			)}
			{role === "projector" && (
				<p className="model-setup-guidance">
					The projector is for image input. You can skip it for text chat.
				</p>
			)}
			<details className="pref-disclosure">
				<summary>
					File details <span aria-hidden="true">·</span> {size(model.bytes)}
				</summary>
				<div className="artifact-meta">
					<span className="filename">{model.name}</span>
					<span className="artifact-meta-sep" aria-hidden="true">
						·
					</span>
					<span>
						Expected size {size(model.bytes)} ({model.bytes.toLocaleString()}{" "}
						bytes)
					</span>
					<span className="artifact-meta-sep" aria-hidden="true">
						·
					</span>
					<span>License {model.license}</span>
				</div>
			</details>
			{progress && (
				<div className="transfer">
					<progress
						aria-label={`${title} · ${phases[progress.phase]}`}
						value={progress.completed}
						max={progress.total}
					/>
					<span>
						{size(progress.completed)} / {size(progress.total)}
					</span>
				</div>
			)}
			<div className="model-actions">
				{action === null && (
					<>
						{status.kind !== "ready" && (
							<>
								<button
									type="button"
									className="btn-primary"
									disabled={disabled}
									onClick={() => start("download")}
								>
									{status.kind === "partial" ? "Resume download" : "Download"}
								</button>
								<button
									type="button"
									disabled={disabled}
									onClick={() => start("import")}
								>
									Import GGUF
								</button>
							</>
						)}
						{status.kind !== "missing" && (
							<button
								type="button"
								disabled={disabled}
								onClick={() => start("remove")}
							>
								Remove
							</button>
						)}
					</>
				)}
				{(action === "import" || action === "download") && (
					<button type="button" disabled={cancelling} onClick={cancel}>
						Cancel
					</button>
				)}
			</div>
		</section>
	);
}

export function ModelManager({
	onTextStatus,
}: {
	onTextStatus?: (status: TextModelStatus) => void;
}) {
	const [models, setModels] = useState<ModelRow[]>([]);
	const [error, setError] = useState("");
	const [loading, setLoading] = useState(true);
	const pending = useRef<Promise<void> | null>(null);
	const requested = useRef(false);

	// A change during a scan requires one fresh scan after it. The host allows only one at a time.
	const refresh = useCallback(() => {
		requested.current = true;
		if (pending.current) return pending.current;
		setLoading(true);
		pending.current = (async () => {
			while (requested.current) {
				requested.current = false;
				try {
					const rows = await listModels();
					if (!requested.current) {
						setModels(rows);
						setError(
							rows.some((model) => model.role === "text")
								? ""
								: "The inventory is missing the text model. Refresh its status to try again.",
						);
					}
				} catch (cause) {
					if (!requested.current) setError(describeError(cause));
				}
			}
			pending.current = null;
			setLoading(false);
		})();
		return pending.current;
	}, []);

	useEffect(() => {
		if (!pending.current) void refresh();
	}, [refresh]);

	const textStatus = error
		? "unavailable"
		: models.find((model) => model.role === "text")?.status.kind;
	useEffect(() => {
		if (textStatus) onTextStatus?.(textStatus);
	}, [onTextStatus, textStatus]);

	return (
		<section className="models" aria-labelledby="models-title">
			<div className="models-heading">
				<div className="pref-copy">
					<h4 id="models-title">Model inventory</h4>
					<p>Download a model or import a matching GGUF file.</p>
				</div>
				<button type="button" disabled={loading} onClick={refresh}>
					Refresh status
				</button>
			</div>
			{loading && <SettingsNotice>Checking model files…</SettingsNotice>}
			{error && (
				<SettingsNotice kind="error" retry={() => void refresh()}>
					Couldn’t check model files. {error}
				</SettingsNotice>
			)}
			{!loading && !error && models.length === 0 && (
				<SettingsNotice>
					No model files are listed by this build.
				</SettingsNotice>
			)}
			{models.map((model) => (
				<Artifact
					key={model.role}
					model={model}
					refresh={refresh}
					inventoryFailed={Boolean(error)}
				/>
			))}
		</section>
	);
}

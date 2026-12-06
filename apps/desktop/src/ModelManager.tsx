/**
 * [INPUT]: The models IPC adapter supplies inventory, command results and transfer progress.
 * [OUTPUT]: ModelManager displays the pinned artifacts and their installation controls.
 * [POS]: Desktop model provisioning view. Each row owns its transfer and cancellation state.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
	cancelModel,
	listModels,
	type ModelProgress,
	type ModelRow,
	removeModel,
	transferModel,
} from "./lib/ipc/models";

type Action = "download" | "import" | "remove";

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
			<h3 id={`model-${role}`}>{title}</h3>
			<p className="filename">{model.name}</p>
			<p>
				Expected size {size(model.bytes)} ({model.bytes.toLocaleString()} bytes){" "}
				· License {model.license}
			</p>
			<output>
				{activity ??
					(inventoryFailed ? "Status unavailable" : statusLabel(model))}
				{message && ` · ${message}`}
			</output>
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

export function ModelManager() {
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
						setError("");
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
		void refresh();
	}, [refresh]);

	return (
		<section className="models" aria-labelledby="models-title">
			<div className="models-heading">
				<h2 id="models-title">Local models</h2>
				<button type="button" disabled={loading} onClick={refresh}>
					Refresh status
				</button>
			</div>
			{loading && <output>Checking model files…</output>}
			{error && <p role="alert">Couldn’t check model files. {error}</p>}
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

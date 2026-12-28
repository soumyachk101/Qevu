/**
 * [INPUT]: Native catalog rows, runtime selection and per-command channels from lib/ipc/models.
 * [OUTPUT]: useLocalModels supplies the shared picker and library snapshot and model actions.
 * [POS]: App owns this hook across routes. Only explicit user actions start transfers or inference.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
	type ActiveModel,
	activeModel,
	type ArtifactId,
	cancelModel,
	type CatalogRow,
	modelCatalog,
	removeModel,
	selectModel,
	transferModel,
} from "../lib/ipc/models";
import {
	canSelect,
	type ModelLibraryProps,
	type ModelRecord,
	type ModelState,
} from "./modelTypes";

type Action = "download" | "import" | "retry" | "remove" | "select";
type Job = {
	id: string;
	controller: AbortController;
	cancelling: boolean;
};

function inventoryState(
	row: CatalogRow,
	active: ActiveModel | null,
): ModelState {
	const { status, bytes, id } = row;
	switch (status.kind) {
		case "ready":
			return { kind: active?.loadedModelId === id ? "in-use" : "ready" };
		case "busy":
			return active?.loadedModelId === id
				? { kind: "in-use" }
				: { kind: "pending", message: "Files in use. Refresh when finished." };
		case "missing":
			return { kind: "available" };
		case "partial":
			return { kind: "paused", completed: status.bytes, total: bytes };
		case "corrupt":
			return { kind: "corrupt" };
	}
}

function record(
	row: CatalogRow,
	active: ActiveModel | null,
	operation?: ModelState,
): ModelRecord {
	const { id, name, role, publisher, quantization, license, bytes, status } =
		row;
	return {
		id,
		name: role === "projector" ? "Gemma 4 E2B vision projector" : name,
		fileName: row.fileName,
		canDiscard: status.kind === "partial" || status.kind === "corrupt",
		role,
		publisher,
		provider: publisher,
		quantization: quantization ?? undefined,
		license,
		bytes,
		storageBytes:
			status.kind === "ready"
				? bytes
				: status.kind === "partial"
					? status.bytes
					: undefined,
		hardwareGuidance:
			role === "projector"
				? "Optional image support for Gemma. Not needed for text chat."
				: row.qualificationStatus === "unqualified"
					? row.supportsSystemRole === false
						? "Experimental · Text only, without project sources or personal memory."
						: "Experimental · Text only. Compatibility unverified."
					: undefined,
		state: operation ?? inventoryState(row, active),
	};
}

function describeError(error: unknown) {
	const code = error instanceof Error ? error.message : String(error);
	switch (code) {
		case "Busy":
		case "runtime busy":
			return "Finish the current reply or model operation, then try again.";
		case "Storage":
		case "UnsafePath":
			return "Check file permissions and choose a regular local file.";
		case "Missing":
		case "SizeMismatch":
		case "DigestMismatch":
			return "Verification failed. Import the matching GGUF or download a fresh copy.";
		case "UnknownModel":
		case "InvalidManifest":
			return "Refresh the catalog or check the Qevu installation.";
		case "MemoryPressure":
			return "Free some memory and select the model again.";
		case "DestinationDenied":
			return "The download was blocked. Import the matching GGUF instead.";
		default:
			return "Couldn’t complete the model operation. Refresh and try again.";
	}
}

export function useLocalModels() {
	const [catalog, setCatalog] = useState<CatalogRow[]>([]);
	const [active, setActive] = useState<ActiveModel | null>(null);
	const [reading, setReading] = useState(true);
	const [readError, setReadError] = useState("");
	const [inventoryError, setInventoryError] = useState("");
	const [actionError, setActionError] = useState("");
	const [operations, setOperations] = useState(new Map<string, ModelState>());
	const jobs = useRef(new Map<ArtifactId, Job>());
	const inventoryVersion = useRef(0);
	const selectionVersion = useRef(0);
	const pending = useRef<Promise<void> | null>(null);
	const mounted = useRef(false);

	const refreshActive = useCallback(async () => {
		if (!mounted.current) return;
		const version = ++selectionVersion.current;
		try {
			const current = await activeModel();
			if (version === selectionVersion.current) {
				setActive(current);
				setReadError("");
			}
		} catch {
			if (version === selectionVersion.current)
				setReadError(
					"Couldn’t read the active model. Refresh after any reply finishes.",
				);
		}
	}, []);

	const refresh = useCallback(() => {
		inventoryVersion.current++;
		selectionVersion.current++;
		if (pending.current) return pending.current;
		setReading(true);
		// Rust grants one inventory permit. If a second job finishes during
		// verification, both jobs must wait for the same fresh snapshot.
		pending.current = (async () => {
			while (mounted.current) {
				const version = inventoryVersion.current;
				try {
					const rows = await modelCatalog();
					if (version !== inventoryVersion.current) continue;
					setCatalog(rows);
					setInventoryError("");
					await refreshActive();
				} catch {
					if (version !== inventoryVersion.current) continue;
					setInventoryError(
						"Couldn’t read local models. Check storage access and refresh.",
					);
				}
				if (version === inventoryVersion.current) break;
			}
			pending.current = null;
			if (mounted.current) setReading(false);
		})();
		return pending.current;
	}, [refreshActive]);

	useEffect(() => {
		mounted.current = true;
		const current = jobs.current;
		void refresh();
		return () => {
			mounted.current = false;
			inventoryVersion.current++;
			selectionVersion.current++;
			for (const job of current.values()) job.controller.abort();
			current.clear();
		};
	}, [refresh]);

	const models = catalog.map((row) => {
		const operation = operations.get(row.id);
		const recovered =
			row.status.kind === "ready" &&
			(operation?.kind === "network-failure" ||
				operation?.kind === "insufficient-disk");
		return record(row, active, recovered ? undefined : operation);
	});
	const activeModelId =
		catalog.find(
			(row) =>
				row.id === active?.activeModelId &&
				(row.status.kind === "ready" ||
					(row.status.kind === "busy" && row.id === active?.loadedModelId)),
		)?.id ?? null;
	const selecting = models.some((model) => model.state.kind === "loading");

	function update(id: string, state?: ModelState) {
		setOperations((previous) => {
			const next = new Map(previous);
			if (state) next.set(id, state);
			else next.delete(id);
			return next;
		});
	}

	async function run(id: string, action: Action) {
		const model = models.find((item) => item.id === id);
		if (!model?.role || (action === "select" && !canSelect(model))) return;
		const { role } = model;
		if (jobs.current.has(role)) {
			setActionError(
				"Finish the current model operation before starting another.",
			);
			return;
		}
		const job: Job = {
			id,
			controller: new AbortController(),
			cancelling: false,
		};
		jobs.current.set(role, job);
		const { signal } = job.controller;
		setActionError("");
		let failure: ModelState | undefined;
		let reconcile = true;
		try {
			if (action === "select") {
				selectionVersion.current++;
				update(id, { kind: "loading" });
				const selected = await selectModel(
					id,
					(event) => {
						if (signal.aborted || event.modelId !== id) return;
						if (event.kind === "failed")
							setActionError(describeError(event.error));
						else if (event.kind === "loading") update(id, { kind: "loading" });
					},
					signal,
				);
				if (signal.aborted) return;
				selectionVersion.current++;
				setActive(selected);
				setReadError("");
				reconcile = false;
			} else if (action === "remove") {
				update(id, {
					kind: "pending",
					installed: model.state.kind === "ready",
					message: "Confirm removal…",
				});
				await removeModel(id);
			} else {
				update(id, {
					kind: "pending",
					cancellable: true,
					message:
						action === "import" ? "Choose a GGUF file…" : "Confirm download…",
				});
				await transferModel(
					action,
					id,
					(event) => {
						if (
							signal.aborted ||
							job.cancelling ||
							event.role !== role ||
							(event.modelId !== undefined && event.modelId !== id)
						)
							return;
						const { phase, completed, total } = event;
						update(
							id,
							phase === "verifying"
								? { kind: phase }
								: { kind: phase, completed, total },
						);
					},
					signal,
				);
			}
		} catch (error) {
			if (signal.aborted) return;
			if (error === "NoSpace") failure = { kind: "insufficient-disk" };
			else if (
				error === "Network" ||
				error === "Timeout" ||
				error === "InvalidResponse"
			)
				failure = { kind: "network-failure" };
			else if (error !== "Cancelled")
				setActionError(`${model.name}: ${describeError(error)}`);
		}
		if (signal.aborted) return;
		job.controller.abort();
		if (reconcile) {
			update(id, {
				kind: "pending",
				installed: model.state.kind === "ready",
				message: "Checking installation…",
			});
			await refresh();
		}
		if (jobs.current.get(role) !== job) return;
		jobs.current.delete(role);
		update(id, failure);
	}

	async function cancel(id: string) {
		const model = models.find((item) => item.id === id);
		const job = model?.role && jobs.current.get(model.role);
		if (
			!job ||
			job.id !== id ||
			job.cancelling ||
			job.controller.signal.aborted
		)
			return;
		job.cancelling = true;
		update(id, { kind: "pending", message: "Cancelling…" });
		try {
			await cancelModel(id);
		} catch {
			if (job.controller.signal.aborted) return;
			job.cancelling = false;
			update(id, model?.state);
			setActionError("Couldn’t cancel the transfer. Try cancelling again.");
		}
	}

	const library: ModelLibraryProps = {
		models,
		activeModelId,
		onSelect: (id) => void run(id, "select"),
		onInstall: (id) => void run(id, "download"),
		onImport: (id) => void run(id, "import"),
		onRetry: (id) => void run(id, "retry"),
		onRemove: (id) => void run(id, "remove"),
		onCancel: (id) => void cancel(id),
	};

	return {
		library,
		reading,
		selecting,
		error: actionError || inventoryError || readError,
		needsSetup: !reading && !activeModelId,
		refreshActive,
		refresh: () => {
			setActionError("");
			setOperations((previous) => {
				const next = new Map(previous);
				for (const [id, state] of previous) {
					if (
						state.kind === "network-failure" ||
						state.kind === "insufficient-disk"
					)
						next.delete(id);
				}
				return next;
			});
			void refresh();
		},
	};
}

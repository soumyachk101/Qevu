/**
 * [INPUT]: Tauri invokes the catalog, transfer and runtime commands registered by main.rs.
 * [OUTPUT]: Typed inventory, active selection, transfer progress and file operations.
 * [POS]: Each invocation owns its channel. Rust resolves catalog IDs and requests consent.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Channel, invoke } from "@tauri-apps/api/core";

export type ArtifactId = "text" | "projector";
type Status =
	| { kind: "missing" | "ready" | "busy" | "corrupt" }
	| { kind: "partial"; bytes: number };

export interface ModelRow {
	role: ArtifactId;
	name: string;
	bytes: number;
	sha256: string;
	license: string;
	status: Status;
}

export interface CatalogRow extends ModelRow {
	fileName?: string;
	id: string;
	publisher: string;
	quantization: string | null;
	qualificationStatus: string | null;
	supportsSystemRole?: boolean | null;
}

export interface ModelProgress {
	modelId?: string;
	role: ArtifactId;
	phase: "downloading" | "importing" | "verifying";
	completed: number;
	total: number;
}

export interface ActiveModel {
	activeModelId: string | null;
	loadedModelId: string | null;
	status: "stopped" | "ready" | "generating" | "failed";
}

export type SelectionEvent =
	| { kind: "loading" | "ready"; modelId: string }
	| { kind: "failed"; modelId: string; error: string };

export function listModels() {
	return invoke<ModelRow[]>("model_list");
}

export function modelCatalog() {
	return invoke<CatalogRow[]>("model_catalog");
}

export function installedModels() {
	return invoke<CatalogRow[]>("model_installed");
}

export function activeModel() {
	return invoke<ActiveModel>("model_active");
}

// Native channels close when the command drops them. Detach the renderer
// callback earlier if the view retires the operation or the invoke rejects.
async function withChannel<Event, Result>(
	receive: (event: Event) => void,
	run: (channel: Channel<Event>) => Promise<Result>,
	signal?: AbortSignal,
) {
	const channel = new Channel<Event>();
	channel.onmessage = receive;
	const detach = () => {
		channel.onmessage = () => {};
	};
	signal?.throwIfAborted();
	signal?.addEventListener("abort", detach, { once: true });
	try {
		return await run(channel);
	} finally {
		signal?.removeEventListener("abort", detach);
		detach();
	}
}

export function selectModel(
	id: string,
	onEvent: (event: SelectionEvent) => void,
	signal?: AbortSignal,
) {
	return withChannel(
		onEvent,
		(events) => invoke<ActiveModel>("model_select", { id, events }),
		signal,
	);
}

export function transferModel(
	action: "download" | "import" | "retry",
	id: string,
	onProgress: (event: ModelProgress) => void,
	signal?: AbortSignal,
) {
	return withChannel(
		onProgress,
		(progress) => invoke<void>(`model_${action}`, { id, progress }),
		signal,
	);
}

export function cancelModel(id: string) {
	return invoke<void>("model_cancel", { id });
}

export function removeModel(id: string) {
	return invoke<void>("model_remove", { id });
}

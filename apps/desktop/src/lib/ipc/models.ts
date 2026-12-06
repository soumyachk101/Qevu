/**
 * [INPUT]: Tauri core invokes model commands and delivers per-transfer channel events.
 * [OUTPUT]: Typed inventory, download, import, cancellation and removal requests.
 * [POS]: Renderer boundary for native model management. Rust selects all files and destinations.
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

export interface ModelProgress {
	role: ArtifactId;
	phase: "downloading" | "importing" | "verifying";
	completed: number;
	total: number;
}

export function listModels() {
	return invoke<ModelRow[]>("model_list");
}

export function transferModel(
	action: "download" | "import",
	id: ArtifactId,
	onProgress: (event: ModelProgress) => void,
) {
	const progress = new Channel<ModelProgress>();
	progress.onmessage = onProgress;
	return invoke<void>(`model_${action}`, { id, progress });
}

export function cancelModel(id: ArtifactId) {
	return invoke<void>("model_cancel", { id });
}

export function removeModel(id: ArtifactId) {
	return invoke<void>("model_remove", { id });
}

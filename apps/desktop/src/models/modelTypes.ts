/**
 * [INPUT]: The host supplies catalog metadata, inventory and byte counts from model transfers.
 * [OUTPUT]: ModelRecord, ModelState, controlled view props and shared selection rules.
 * [POS]: The library and chat picker share one snapshot. The host owns all operations.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { ArtifactId, ModelProgress } from "../lib/ipc/models";

type TransferBytes = Pick<ModelProgress, "completed" | "total">;

export type ModelState =
	| { kind: "available" | "corrupt" | "ready" | "loading" | "in-use" }
	| {
			kind: "pending" | "unavailable";
			cancellable?: boolean;
			installed?: boolean;
			message?: string;
	  }
	| ({ kind: "downloading" | "importing" | "paused" } & TransferBytes)
	| { kind: "verifying" }
	| { kind: "insufficient-disk" | "network-failure"; message?: string };

export interface ModelRecord {
	id: string;
	name: string;
	fileName?: string;
	canDiscard?: boolean;
	role?: ArtifactId;
	provider?: string;
	publisher?: string;
	quantization?: string;
	bytes?: number;
	storageBytes?: number;
	license?: string;
	hardwareGuidance?: string;
	state: ModelState;
}

type ModelAction = (id: string) => void;

interface ModelSelection {
	models: readonly ModelRecord[];
	activeModelId: string | null;
	onSelect: ModelAction;
}

export interface ModelLibraryProps extends ModelSelection {
	onInstall: ModelAction;
	onImport?: ModelAction;
	onPause?: ModelAction;
	onCancel?: ModelAction;
	onRetry: ModelAction;
	onRemove: ModelAction;
}

export interface ModelPickerProps extends ModelSelection {
	onOpenLibrary: () => void;
	disabled?: boolean;
}

export function isInstalled({ state }: ModelRecord) {
	switch (state.kind) {
		case "ready":
		case "loading":
		case "in-use":
			return true;
		case "pending":
		case "unavailable":
			return state.installed === true;
		default:
			return false;
	}
}

export function canSelect(model: ModelRecord) {
	return model.role !== "projector" && model.state.kind === "ready";
}

export function modelLabel(model: ModelRecord) {
	return [model.name, model.quantization, model.publisher || model.provider]
		.filter(Boolean)
		.join(" · ");
}

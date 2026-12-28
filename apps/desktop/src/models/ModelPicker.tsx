/**
 * [INPUT]: The chat host supplies the model snapshot, active ID and navigation callbacks.
 * [OUTPUT]: ModelPicker lists installed chat models, announces loading and opens the Settings library.
 * [POS]: The host confirms selection. A loading target never replaces the committed active ID.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { Button, Select } from "../ui/primitives";
import {
	canSelect,
	isInstalled,
	type ModelPickerProps,
	modelLabel,
	type ModelRecord,
} from "./modelTypes";
import "./models.css";

function optionLabel(model: ModelRecord) {
	const label = model.name;
	switch (model.state.kind) {
		case "loading":
			return `${label} · Loading…`;
		case "pending":
			return `${label} · Pending`;
		case "unavailable":
			return `${label} · Unavailable`;
		default:
			return label;
	}
}

export function ModelPicker({
	models,
	activeModelId,
	onSelect,
	onOpenLibrary,
	disabled,
}: ModelPickerProps) {
	const installed = models.filter(
		(model) => model.role !== "projector" && isInstalled(model),
	);
	const active = installed.find((model) => model.id === activeModelId);
	const loading = installed.find((model) => model.state.kind === "loading");

	return (
		<div className="qv-model-picker">
			{loading && (
				<span role="status" title={modelLabel(loading)}>
					Loading {loading.name}…
				</span>
			)}
			{installed.length > 0 && (
				<Select
					hidden={!!loading}
					aria-label="Chat model"
					title={active ? modelLabel(active) : "Choose a model"}
					value={active?.id ?? ""}
					disabled={disabled || !!loading || !installed.some(canSelect)}
					onChange={(event) => onSelect(event.currentTarget.value)}
				>
					{!active && (
						<option value="" disabled>
							{activeModelId ? "Model unavailable" : "Choose a model"}
						</option>
					)}
					{installed.map((model) => (
						<option
							key={model.id}
							value={model.id}
							disabled={!canSelect(model)}
						>
							{optionLabel(model)}
						</option>
					))}
				</Select>
			)}
			<Button
				variant="quiet"
				aria-label="Open model library"
				title="Open model library"
				onClick={onOpenLibrary}
			>
				<svg
					aria-hidden="true"
					width="17"
					height="17"
					viewBox="0 0 20 20"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.5"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<rect x="2" y="3" width="4" height="14" rx="1" />
					<path d="M9 3v14M12.5 4l4-1 2 13-4 1z" />
				</svg>
				{!installed.length && "Local models"}
			</Button>
		</div>
	);
}

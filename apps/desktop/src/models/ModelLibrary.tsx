/**
 * [INPUT]: ModelLibraryProps supplies model metadata, transfer snapshots and command callbacks.
 * [OUTPUT]: ModelLibrary shows installed files, transfers, a filtered catalog.
 * [POS]: Settings embeds this view. The native host confirms removal and network access.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useState } from "react";
import { Button, Select, SettingsGroup, SettingsRow } from "../ui/primitives";
import {
	canSelect,
	isInstalled,
	type ModelLibraryProps,
	type ModelRecord,
	type ModelState,
	modelLabel,
} from "./modelTypes";
import "./models.css";

function size(bytes: number) {
	if (bytes < 1000) return `${bytes} B`;
	if (bytes < 1e6) return `${(bytes / 1e3).toFixed(1)} kB`;
	if (bytes < 1e9) return `${(bytes / 1e6).toFixed(1)} MB`;
	return `${(bytes / 1e9).toFixed(2)} GB`;
}

const statusLabels: Record<ModelState["kind"], string> = {
	available: "",
	ready: "Ready",
	loading: "Loading…",
	"in-use": "In use",
	pending: "Pending…",
	downloading: "Downloading",
	importing: "Importing",
	paused: "Paused",
	verifying: "Verifying file…",
	corrupt: "Corrupt file. Download a fresh copy.",
	"insufficient-disk": "Not enough disk space. Free up space and retry.",
	"network-failure": "Download interrupted. Check your connection and retry.",
	unavailable: "Unavailable",
};

function ModelDetails({ model }: { model: ModelRecord }) {
	const { state, bytes, storageBytes, license, provider, publisher } = model;
	const metadata = [
		publisher,
		provider !== publisher && provider,
		model.quantization,
		bytes != null && size(bytes),
		license,
		storageBytes != null &&
			storageBytes !== bytes &&
			`${size(storageBytes)} on disk`,
	].filter(Boolean);
	const label =
		("message" in state && state.message) || statusLabels[state.kind];

	return (
		<div className="qv-model-details">
			{metadata.length > 0 && (
				<div
					title={bytes == null ? undefined : `${bytes.toLocaleString()} bytes`}
				>
					{metadata.join(" · ")}
				</div>
			)}
			{model.hardwareGuidance && <div>{model.hardwareGuidance}</div>}
			<output data-state={state.kind}>
				{label && <span className="sr-only">{model.name} </span>}
				{label}
			</output>
			{"completed" in state && (
				<div className="qv-model-transfer">
					<progress
						aria-label={`${label} ${model.name}`}
						value={state.total > 0 ? state.completed : undefined}
						max={state.total > 0 ? state.total : undefined}
					/>
					<span>
						{size(state.completed)}
						{state.total > 0 && ` / ${size(state.total)}`}
					</span>
				</div>
			)}
			{state.kind === "verifying" && (
				<progress aria-label={`Verifying ${model.name}`} />
			)}
		</div>
	);
}

function RemoveModel({
	model,
	onRemove,
}: {
	model: ModelRecord;
	onRemove: ModelLibraryProps["onRemove"];
}) {
	return (
		<Button
			variant="quiet"
			aria-label={`Remove ${modelLabel(model)}`}
			aria-haspopup="dialog"
			onClick={() => onRemove(model.id)}
		>
			Remove…
		</Button>
	);
}

function ModelActions({
	model,
	library,
}: {
	model: ModelRecord;
	library: ModelLibraryProps;
}) {
	const { id, state } = model;
	const { onPause, onCancel, onImport, onInstall, onRetry } = library;
	const label = modelLabel(model);
	switch (state.kind) {
		case "ready":
			return (
				<>
					{canSelect(model) && id !== library.activeModelId && (
						<Button
							aria-label={`Select ${label}`}
							onClick={() => library.onSelect(id)}
						>
							Select
						</Button>
					)}
					<RemoveModel model={model} onRemove={library.onRemove} />
				</>
			);
		case "pending":
			if (!state.cancellable) return null;
			return (
				onCancel && (
					<Button aria-label={`Cancel ${label}`} onClick={() => onCancel(id)}>
						Cancel
					</Button>
				)
			);
		case "verifying":
		case "downloading":
		case "importing":
			return (
				<>
					{state.kind === "downloading" && onPause && (
						<Button aria-label={`Pause ${label}`} onClick={() => onPause(id)}>
							Pause
						</Button>
					)}
					{onCancel && (
						<Button aria-label={`Cancel ${label}`} onClick={() => onCancel(id)}>
							Cancel
						</Button>
					)}
				</>
			);
		case "paused":
		case "available":
		case "corrupt":
		case "network-failure":
		case "insufficient-disk": {
			const resume = state.kind === "paused";
			const retry = !resume && state.kind !== "available";
			const action = resume ? "Resume" : retry ? "Retry" : "Install";
			return (
				<>
					{model.canDiscard && (
						<RemoveModel model={model} onRemove={library.onRemove} />
					)}
					{onImport && (
						<Button
							variant="quiet"
							title={model.fileName}
							aria-label={`Import GGUF for ${label}`}
							onClick={() => onImport(id)}
						>
							Import GGUF
						</Button>
					)}
					<Button
						aria-label={`${action} ${label}`}
						onClick={() => (retry ? onRetry : onInstall)(id)}
					>
						{action}
					</Button>
				</>
			);
		}
		default:
			return null;
	}
}

function ModelRows({
	models,
	library,
}: {
	models: readonly ModelRecord[];
	library: ModelLibraryProps;
}) {
	return models.map((model) => (
		<SettingsRow
			key={model.id}
			label={
				<div className="qv-model-title">
					<strong>{model.name}</strong>
					{library.activeModelId === model.id && <span>Active</span>}
				</div>
			}
			description={<ModelDetails model={model} />}
		>
			<ModelActions model={model} library={library} />
		</SettingsRow>
	));
}

export function ModelLibrary(library: ModelLibraryProps) {
	const [search, setSearch] = useState("");
	const [provider, setProvider] = useState("");
	const installed: ModelRecord[] = [];
	const transfers: ModelRecord[] = [];
	const catalog: ModelRecord[] = [];
	const providers = new Set<string>();
	for (const model of library.models) {
		const { state } = model;
		if (isInstalled(model)) {
			installed.push(model);
		} else if (
			"completed" in state ||
			state.kind === "verifying" ||
			state.kind === "pending"
		) {
			transfers.push(model);
		} else {
			catalog.push(model);
			if (model.provider) providers.add(model.provider);
		}
	}

	const filter = providers.has(provider) ? provider : "";
	const query = search.trim().toLowerCase();
	const matches = catalog.filter((model) => {
		if (filter && model.provider !== filter) return false;
		return [modelLabel(model), model.id, model.provider, model.license]
			.join(" ")
			.toLowerCase()
			.includes(query);
	});

	return (
		<div className="qv-model-library">
			{installed.length > 0 && (
				<SettingsGroup title="Installed">
					<ModelRows models={installed} library={library} />
				</SettingsGroup>
			)}

			{transfers.length > 0 && (
				<SettingsGroup title="Transfers">
					<ModelRows models={transfers} library={library} />
				</SettingsGroup>
			)}

			<SettingsGroup title="Catalog">
				<div className="qv-model-filters">
					<input
						type="search"
						aria-label="Search catalog"
						placeholder="Search models or publishers"
						value={search}
						onChange={(event) => setSearch(event.currentTarget.value)}
					/>
					<Select
						aria-label="Filter by provider"
						value={filter}
						onChange={(event) => setProvider(event.currentTarget.value)}
					>
						<option value="">All providers</option>
						{Array.from(providers)
							.sort()
							.map((name) => (
								<option key={name} value={name}>
									{name}
								</option>
							))}
					</Select>
				</div>
				{matches.length ? (
					<ModelRows models={matches} library={library} />
				) : (
					<div className="qv-model-empty">
						<output>
							{!catalog.length
								? "No additional models available."
								: "No models match these filters."}
						</output>
						{(query || filter) && (
							<Button
								variant="quiet"
								onClick={() => {
									setSearch("");
									setProvider("");
								}}
							>
								Clear filters
							</Button>
						)}
					</div>
				)}
			</SettingsGroup>
		</div>
	);
}

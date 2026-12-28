/**
 * [INPUT]: Rust exposes runtime_status, vision capabilities and durable personal memory consent.
 * [OUTPUT]: ChatSettings presents a refreshable inference snapshot and changes consent for saved chats.
 * [POS]: The chat workspace owns fact editing. Settings never reads facts or starts inference.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useId, useState } from "react";
import { type VisionCapabilities, visionCapabilities } from "../lib/ipc/media";
import { memoryEnabled, setMemoryEnabled } from "../lib/ipc/memory";
import { Button, SettingsGroup, SettingsRow, Switch } from "../ui/primitives";

const runtimeLabels = {
	stopped: "Stopped",
	ready: "Ready",
	generating: "Generating a reply",
	failed: "Failed",
};

function Inference({ onOpenModels }: { onOpenModels: () => void }) {
	const [runtime, setRuntime] = useState("");
	const [vision, setVision] = useState<VisionCapabilities | null>(null);
	const [reading, setReading] = useState(true);

	useEffect(() => {
		if (!reading) return;
		let active = true;
		void Promise.allSettled([
			invoke<keyof typeof runtimeLabels>("runtime_status"),
			visionCapabilities(),
		]).then(([status, capabilities]) => {
			if (!active) return;
			setRuntime(
				status.status === "fulfilled"
					? (runtimeLabels[status.value] ?? "Unknown")
					: status.reason === "runtime busy"
						? "Busy"
						: "Couldn’t read runtime status",
			);
			setVision(
				capabilities.status === "fulfilled" ? capabilities.value : null,
			);
			setReading(false);
		});
		return () => {
			active = false;
		};
	}, [reading]);

	return (
		<SettingsGroup title="Local inference">
			<SettingsRow
				label="Runtime"
				description="Starts on demand and unloads when idle."
			>
				<span role="status">{reading ? "Reading status…" : runtime}</span>
				<Button disabled={reading} onClick={() => setReading(true)}>
					Refresh
				</Button>
			</SettingsRow>
			<SettingsRow
				label="Image attachments"
				description={!reading && vision?.reason}
			>
				<span>
					{reading
						? "Checking support…"
						: !vision
							? "Couldn’t read image support"
							: vision.runtimeVisionReady
								? "Available"
								: vision.projectorInstalled
									? "Unavailable"
									: "Projector required"}
				</span>
				<Button onClick={onOpenModels}>Local models</Button>
			</SettingsRow>
		</SettingsGroup>
	);
}

export function ChatSettings({
	onOpenModels,
	onMemoryChange,
}: {
	onOpenModels: () => void;
	onMemoryChange?: (enabled: boolean) => void;
}) {
	const id = useId();
	const [enabled, setEnabled] = useState<boolean | null>(null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");

	useEffect(() => {
		if (enabled !== null || error) return;
		let active = true;
		void memoryEnabled().then(
			(value) => {
				if (active) setEnabled(value);
			},
			() => {
				if (active) setError("Couldn’t read the memory setting.");
			},
		);
		return () => {
			active = false;
		};
	}, [enabled, error]);

	async function changeConsent(next: boolean) {
		setSaving(true);
		setError("");
		try {
			await setMemoryEnabled(next);
			setEnabled(next);
			onMemoryChange?.(next);
		} catch {
			setError("Couldn’t save the memory setting. Try again.");
		} finally {
			setSaving(false);
		}
	}

	return (
		<>
			<SettingsGroup
				title="Saved conversations"
				description="Review and delete facts in the conversation where you saved them. Temporary chats never use personal memory."
			>
				<SettingsRow
					label="Personal memory"
					htmlFor={id}
					description="Use approved facts in replies. Turning this off keeps existing facts."
				>
					{error && <span role="alert">{error}</span>}
					{enabled === null &&
						(error ? (
							<Button onClick={() => setError("")}>Try again</Button>
						) : (
							<span role="status">Reading setting…</span>
						))}
					{saving && <span role="status">Saving…</span>}
					<Switch
						id={id}
						checked={enabled === true}
						disabled={saving || enabled === null}
						onChange={(event) => void changeConsent(event.target.checked)}
					/>
				</SettingsRow>
			</SettingsGroup>
			<Inference onOpenModels={onOpenModels} />
		</>
	);
}

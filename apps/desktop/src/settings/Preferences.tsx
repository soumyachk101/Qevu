/**
 * [INPUT]: App supplies saved preferences and a native write callback. Older hosts pass the launch check separately.
 * [OUTPUT]: Preferences renders the General and Appearance controls and reports failed reads and writes.
 * [POS]: The host publishes committed state. Only the pending theme is previewed before the write resolves.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useId, useState } from "react";
import { type Appearance, AppearanceSettings } from "../AppearanceSettings";
import { Button, SettingsGroup, SettingsRow, Switch } from "../ui/primitives";

export interface SettingsPreferences {
	appearance: Appearance;
	autoCheckUpdates: boolean;
}

export interface PreferenceProps {
	preferences?: SettingsPreferences | null;
	onSavePreferences?: (next: SettingsPreferences) => Promise<void>;
	preferencesError?: string;
	onRetryPreferences?: () => void;
	autoCheckUpdates?: boolean;
	onToggleAutoCheck?: (enabled: boolean) => void | Promise<void>;
}

export function Preferences({
	section,
	preferences,
	onSavePreferences,
	preferencesError,
	onRetryPreferences,
	autoCheckUpdates,
	onToggleAutoCheck,
}: PreferenceProps & { section: string }) {
	const launchId = useId();
	const [pending, setPending] = useState<Partial<SettingsPreferences> | null>(
		null,
	);
	const [failure, setFailure] = useState("");
	const native =
		preferences !== undefined || !!onSavePreferences || !!preferencesError;
	const unavailable = native && (!preferences || !onSavePreferences);
	const checked = native ? preferences?.autoCheckUpdates : autoCheckUpdates;
	const showLaunch = native || (checked !== undefined && !!onToggleAutoCheck);

	async function save(change: Partial<SettingsPreferences>) {
		if (pending || unavailable) return;
		setPending(change);
		setFailure("");
		try {
			if (preferences && onSavePreferences) {
				await onSavePreferences({ ...preferences, ...change });
			} else if (change.autoCheckUpdates !== undefined) {
				await onToggleAutoCheck?.(change.autoCheckUpdates);
			}
		} catch {
			setFailure(
				change.appearance
					? "Couldn’t save the appearance. Choose a theme to try again."
					: "Couldn’t save the update preference. Try changing it again.",
			);
		} finally {
			setPending(null);
		}
	}

	return (
		<>
			{section === "general" && showLaunch && (
				<SettingsGroup title="On launch">
					<SettingsRow
						label="Check for updates on launch"
						htmlFor={launchId}
						description="Contact GitHub for new releases. You decide when to install them."
					>
						<Switch
							id={launchId}
							checked={pending?.autoCheckUpdates ?? checked ?? false}
							disabled={unavailable || !!pending}
							onChange={(event) =>
								void save({ autoCheckUpdates: event.target.checked })
							}
						/>
					</SettingsRow>
				</SettingsGroup>
			)}
			<div hidden={section !== "appearance"}>
				<SettingsGroup title="Color scheme">
					<SettingsRow
						label="Appearance"
						description="System follows your device’s light or dark appearance."
					>
						{native ? (
							<AppearanceSettings
								value={
									pending?.appearance ?? preferences?.appearance ?? "system"
								}
								onChange={(appearance) => void save({ appearance })}
								disabled={unavailable || !!pending}
							/>
						) : (
							<AppearanceSettings />
						)}
					</SettingsRow>
				</SettingsGroup>
			</div>
			{(section === "general" || section === "appearance") &&
				(preferencesError ? (
					<div role="alert">
						{preferencesError}{" "}
						{onRetryPreferences && (
							<Button onClick={onRetryPreferences}>Try again</Button>
						)}
					</div>
				) : unavailable && !preferences ? (
					<p role="status">Reading preferences…</p>
				) : unavailable ? (
					<p role="alert">Preferences are read-only on this host.</p>
				) : pending ? (
					<p role="status">Saving preferences…</p>
				) : failure ? (
					<p role="alert">{failure}</p>
				) : null)}
		</>
	);
}

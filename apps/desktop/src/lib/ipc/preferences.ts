/**
 * [INPUT]: Rust reads and commits the two desktop preferences in the durable store.
 * [OUTPUT]: readPreferences offers legacy values for first use. savePreferences returns the host commit.
 * [POS]: App reads these values before the launch update check. Settings previews pending edits.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import type { SettingsPreferences } from "../../settings/Preferences";

function legacyPreferences(): SettingsPreferences | null {
	try {
		const theme = window.localStorage.getItem("qevu.appearance.v1");
		const updates = window.localStorage.getItem("qevu.autoUpdates.v1");
		if (theme === null && updates === null) return null;
		return {
			appearance: theme === "light" || theme === "dark" ? theme : "system",
			autoCheckUpdates: updates === "true",
		};
	} catch {
		return null;
	}
}

function decode(value: SettingsPreferences) {
	if (
		!value ||
		!["system", "light", "dark"].includes(value.appearance) ||
		typeof value.autoCheckUpdates !== "boolean"
	) {
		throw new Error("Invalid desktop preferences");
	}
	return {
		appearance: value.appearance,
		autoCheckUpdates: value.autoCheckUpdates,
	};
}

export function readPreferences() {
	return invoke<SettingsPreferences>("preferences_get", {
		legacy: legacyPreferences(),
	}).then(decode);
}

export function savePreferences(preferences: SettingsPreferences) {
	return invoke<SettingsPreferences>("preferences_set", { preferences }).then(
		decode,
	);
}

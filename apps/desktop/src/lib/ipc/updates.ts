/**
 * [INPUT]: Tauri invoke bridge to the native GitHub release updater and restart commands.
 * [OUTPUT]: Typed wrappers for update check, SHA-256 verified update installation, and clean host restart.
 * [POS]: IPC boundary for Settings -> Updates; renderer never touches GitHub directly.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";

export interface ReleaseAsset {
	name: string;
	url: string;
	bytes: number;
	sha256: string;
}

export interface UpdateCheckResult {
	currentVersion: string;
	latestVersion: string;
	tag: string;
	title: string;
	publishedAt: string;
	notes: string;
	releaseUrl: string;
	updateAvailable: boolean;
	asset: ReleaseAsset | null;
}

export interface UpdateInstallResult {
	version: string;
	filePath: string;
	sha256: string;
	appliedToAppBundle: boolean;
	requiresRestart: boolean;
	message: string;
}

export function checkAppUpdates(silent = false) {
	return silent
		? invoke<UpdateCheckResult>("app_update_check", { silent: true })
		: invoke<UpdateCheckResult>("app_update_check");
}

export function installAppUpdate(latestVersion: string, asset: ReleaseAsset) {
	return invoke<UpdateInstallResult>("app_update_install", {
		latestVersion,
		asset,
	});
}

export function restartApp() {
	return invoke<void>("app_restart");
}

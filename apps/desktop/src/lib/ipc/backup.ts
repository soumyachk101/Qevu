/**
 * [INPUT]: Tauri invokes native branch, plaintext export, and encrypted workspace backup commands.
 * [OUTPUT]: Typed helpers for branch management, sanitized export, and passphrase-protected recovery.
 * [POS]: Keeps backup archive filenames and conversation scopes explicit at the native boundary.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";

export interface Branch {
	id: string;
	conversationId: string;
	ancestorMessageId: string | null;
	ancestorOrdinal: number | null;
	isRoot: boolean;
	ownMessages: number;
	createdAt: number;
	preview: string;
}

export interface ExportPayload {
	warning: string;
	format: "markdown" | "json";
	content: string;
}

export interface BackupManifest {
	backupVersion: number;
	schemaVersion: number;
	runtimeVersion: string;
	createdAtMs: number;
	excludesModelWeights: boolean;
	excludesSecrets: boolean;
	dbSha256: string;
}

export interface BackupResult {
	archiveName: string;
	manifest: BackupManifest;
}

export interface BackupEntry {
	archiveName: string;
	bytes: number;
	modifiedAtMs: number;
}

export function listBranches(temporary: boolean, conversationId: string) {
	return invoke<Branch[]>("branch_list", { temporary, conversationId });
}

export function createBranch(
	temporary: boolean,
	conversationId: string,
	ancestorMessageId: string,
) {
	return invoke<string>("branch_create", {
		temporary,
		conversationId,
		ancestorMessageId,
	});
}

export function deleteBranch(
	temporary: boolean,
	conversationId: string,
	branchId: string,
) {
	return invoke<void>("branch_delete", {
		temporary,
		conversationId,
		branchId,
	});
}

export function exportBranch(
	temporary: boolean,
	conversationId: string,
	branchId: string,
	format: "markdown" | "json",
) {
	return invoke<ExportPayload>("branch_export", {
		temporary,
		conversationId,
		branchId,
		format,
	});
}

export function listBackups() {
	return invoke<BackupEntry[]>("backup_list");
}

export function exportBackup(archiveName: string, passphrase: string) {
	return invoke<BackupResult>("backup_export", { archiveName, passphrase });
}

export function restoreBackup(archiveName: string, passphrase: string) {
	return invoke<BackupManifest>("backup_restore", { archiveName, passphrase });
}

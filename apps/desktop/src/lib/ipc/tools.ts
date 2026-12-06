/**
 * [INPUT]: Tauri IPC commands for LUM-11 permission-gated deterministic tools.
 * [OUTPUT]: Typed wrappers for tool specs, selected-file grants, scope preview and approved execution.
 * [POS]: Renderer boundary; never passes approval tokens or filesystem privileges directly.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";

export type PermissionClass = "deterministicCompute" | "selectedFileRead";

export interface ToolSpec {
	name: string;
	description: string;
	permissionClass: PermissionClass;
	deadlineMs: number;
	resultSizeLimit: number;
	maxIterations: number;
}

export interface SelectedFileInfo {
	id: string;
	displayName: string;
	byteLen: number;
}

export interface ProposedToolCall {
	name: string;
	arguments: Record<string, unknown>;
}

export interface ToolPreview {
	toolName: string;
	permissionClass: PermissionClass;
	scope: string;
	action: string;
	deadlineMs: number;
	resultSizeLimit: number;
}

export interface ToolResult {
	toolName: string;
	output: Record<string, unknown>;
	outputText: string;
	truncated: boolean;
	elapsedMs: number;
}

export function listTools(): Promise<ToolSpec[]> {
	return invoke("tools_list");
}

export function listSelectedToolFiles(): Promise<SelectedFileInfo[]> {
	return invoke("tools_selected_files");
}

export function selectToolFile(): Promise<SelectedFileInfo | null> {
	return invoke("tools_select_file");
}

export function revokeToolFile(id: string): Promise<boolean> {
	return invoke("tools_revoke_file", { id });
}

export function previewToolCall(
	proposal: ProposedToolCall,
): Promise<ToolPreview> {
	return invoke("tools_preview", { proposal });
}

export function executeToolCall(
	proposal: ProposedToolCall,
	approved: boolean,
): Promise<ToolResult> {
	return invoke("tools_execute", { proposal, approved });
}

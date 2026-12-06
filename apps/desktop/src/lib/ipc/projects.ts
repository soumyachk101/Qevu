/**
 * [INPUT]: Tauri invokes project management, preview, bounded import, and source preview commands.
 * [OUTPUT]: Typed project, preview, source, and citation-anchor contracts for the renderer.
 * [POS]: Projects feature's only native IPC transport.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";

export interface Project {
	id: string;
	name: string;
	createdAt: number;
	updatedAt: number;
	documentCount: number;
}

export type SkipReason =
	| "gitignore"
	| "excluded"
	| "symlink"
	| "oversized"
	| "binary"
	| "secret"
	| "unsupported"
	| "fileCountLimit"
	| "malformed";

export interface PreviewCandidate {
	path: string;
	relativePath: string;
	displayName: string;
	mediaType: string;
	bytes: number;
}

export interface PreviewSkipped {
	relativePath: string;
	displayName: string;
	reason: SkipReason;
}

export interface ImportPreview {
	selectedPaths: string[];
	included: PreviewCandidate[];
	skipped: PreviewSkipped[];
	totalBytes: number;
	truncated: boolean;
}

export interface ImportFailure {
	relativePath: string;
	reason: SkipReason;
}

export interface ImportReport {
	importedCount: number;
	replacedCount: number;
	chunkCount: number;
	skipped: PreviewSkipped[];
	failed: ImportFailure[];
}

export interface ProjectSource {
	id: string;
	projectId: string;
	displayName: string;
	relativePath: string;
	mediaType: string;
	contentHash: string;
	byteSize: number;
	pageCount: number | null;
	lineCount: number;
	chunkCount: number;
	status: string;
	createdAt: number;
}

export interface SourceChunkView {
	ordinal: number;
	page: number | null;
	lineStart: number;
	lineEnd: number;
	text: string;
	contentHash: string;
}

export interface SourceView {
	document: ProjectSource;
	chunks: SourceChunkView[];
	highlightedPage: number | null;
	highlightedLineStart: number | null;
	highlightedLineEnd: number | null;
}

export function createProject(name: string) {
	return invoke<Project>("project_create", { name });
}

export function listProjects() {
	return invoke<Project[]>("project_list");
}

export function deleteProject(projectId: string) {
	return invoke<void>("project_delete", { projectId });
}

export function previewProjectImport(options: {
	paths?: string[];
	pickMode?: "files" | "folder";
	excludes?: string[];
}) {
	return invoke<ImportPreview>("project_preview", options);
}

export function importProjectSources(
	projectId: string,
	paths: string[],
	excludes: string[],
) {
	return invoke<ImportReport>("project_import", {
		projectId,
		paths,
		excludes,
	});
}

export function listProjectSources(projectId: string) {
	return invoke<ProjectSource[]>("project_sources", { projectId });
}

export function openProjectSource(
	projectId: string,
	documentId: string,
	locator?: { page?: number; lineStart?: number; lineEnd?: number },
) {
	return invoke<SourceView>("project_source_open", {
		projectId,
		documentId,
		...(locator?.page !== undefined ? { page: locator.page } : {}),
		...(locator?.lineStart !== undefined
			? { lineStart: locator.lineStart }
			: {}),
		...(locator?.lineEnd !== undefined ? { lineEnd: locator.lineEnd } : {}),
	});
}

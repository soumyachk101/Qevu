/**
 * [INPUT]: The projects IPC adapter manages scoped project documents, previews, and source viewers.
 * [OUTPUT]: Flagship two-pane local knowledge base with inline creation, capability welcome state, media-type badges and citation reader.
 * [POS]: Mounted as a primary workspace from the main sidebar and opened automatically on chat citation links.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
	createProject,
	deleteProject,
	type ImportPreview,
	importProjectSources,
	listProjectSources,
	listProjects,
	openProjectSource,
	type Project,
	type ProjectSource,
	previewProjectImport,
	type SkipReason,
	type SourceView,
} from "./lib/ipc/projects";
import { Button } from "./ui/primitives";
import "./projects.css";

export interface CitationTarget {
	projectId: string;
	documentId: string;
	page?: number | null;
	lineStart: number;
	lineEnd: number;
}

const skipLabels: Record<SkipReason, string> = {
	gitignore: "Ignored by .gitignore",
	excluded: "Excluded",
	symlink: "Rejected symlink",
	oversized: "Exceeds 25 MiB limit",
	binary: "Binary file rejected",
	secret: "Secret pattern rejected",
	unsupported: "Unsupported format",
	fileCountLimit: "Exceeds 200-file limit",
	malformed: "Malformed or unsafe document",
};

const errorMessages: Record<string, string> = {
	UnsafePath: "The selected path is unsafe or uses a symlink.",
	OversizedFile: "A selected file exceeds the 25 MiB limit.",
	TooManyFiles: "Too many files selected (limit 200 per import).",
	SecretDetected: "Secret files or credential patterns cannot be imported.",
	BinaryFile: "Binary files are excluded from project indexing.",
	Busy: "Another project import is currently in progress.",
	NotFound: "The selected project or source no longer exists.",
	InvalidInput: "Enter a valid project name.",
};

function describeError(cause: unknown) {
	const code = cause instanceof Error ? cause.message : String(cause);
	return errorMessages[code] ?? "Couldn’t complete the project operation.";
}

function formatLocation(
	page: number | null | undefined,
	lineStart: number,
	lineEnd: number,
) {
	return page
		? `Page ${page} · lines ${lineStart}–${lineEnd}`
		: `Lines ${lineStart}–${lineEnd}`;
}

function shortTypeBadge(mediaType: string, relativePath: string): string {
	if (/pdf/i.test(mediaType) || /\.pdf$/i.test(relativePath)) return "PDF";
	if (/word|docx/i.test(mediaType) || /\.docx?$/i.test(relativePath))
		return "DOCX";
	if (/markdown/i.test(mediaType) || /\.mdx?$/i.test(relativePath)) return "MD";
	if (/json/i.test(mediaType) || /\.json$/i.test(relativePath)) return "JSON";
	if (/\.(ts|tsx|js|jsx|rs|py|go|css|html)$/i.test(relativePath)) return "CODE";
	return "TXT";
}

export function Projects({
	selectedProjectId,
	onSelectProject,
	citationTarget,
	onClearCitationTarget,
}: {
	selectedProjectId: string | null;
	onSelectProject: (project: Project | null) => void;
	citationTarget?: CitationTarget | null;
	onClearCitationTarget?: () => void;
}) {
	const [projects, setProjects] = useState<Project[]>([]);
	const [sources, setSources] = useState<ProjectSource[]>([]);
	const [newName, setNewName] = useState("");
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState("");
	const [error, setError] = useState("");
	const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
	const [preview, setPreview] = useState<ImportPreview | null>(null);
	const [excluded, setExcluded] = useState<Set<string>>(() => new Set());
	const [sourceView, setSourceView] = useState<SourceView | null>(null);
	const nameInputRef = useRef<HTMLInputElement>(null);

	const refreshProjects = useCallback(async () => {
		setLoading(true);
		setError("");
		try {
			const rows = await listProjects();
			setProjects(rows);
		} catch (cause) {
			setError(describeError(cause));
		} finally {
			setLoading(false);
		}
	}, []);

	const refreshSources = useCallback(async (projectId: string) => {
		try {
			const rows = await listProjectSources(projectId);
			setSources(rows);
		} catch (cause) {
			setError(describeError(cause));
		}
	}, []);

	useEffect(() => {
		void refreshProjects();
	}, [refreshProjects]);

	useEffect(() => {
		setConfirmDelete(null);
		setPreview(null);
		setExcluded(new Set());
		if (!selectedProjectId) {
			setSources([]);
			return;
		}
		void refreshSources(selectedProjectId);
	}, [selectedProjectId, refreshSources]);

	useEffect(() => {
		if (!citationTarget) return;
		let active = true;
		void openProjectSource(
			citationTarget.projectId,
			citationTarget.documentId,
			{
				page: citationTarget.page ?? undefined,
				lineStart: citationTarget.lineStart,
				lineEnd: citationTarget.lineEnd,
			},
		)
			.then((view) => {
				if (active) {
					setSourceView(view);
					setError("");
				}
			})
			.catch((cause) => {
				if (active) setError(describeError(cause));
			});
		return () => {
			active = false;
		};
	}, [citationTarget]);

	async function handleCreate(event: React.FormEvent) {
		event.preventDefault();
		const trimmed = newName.trim();
		if (!trimmed || busy) return;
		setBusy(true);
		setError("");
		setStatus("");
		try {
			const created = await createProject(trimmed);
			setNewName("");
			setProjects((rows) => [created, ...rows]);
			onSelectProject(created);
			setStatus(`Created project ${created.name}.`);
		} catch (cause) {
			setError(describeError(cause));
		} finally {
			setBusy(false);
		}
	}

	async function handleDelete(projectId: string) {
		if (busy) return;
		setBusy(true);
		setError("");
		setStatus("");
		try {
			await deleteProject(projectId);
			setConfirmDelete(null);
			setProjects((rows) => rows.filter((p) => p.id !== projectId));
			if (selectedProjectId === projectId) {
				onSelectProject(null);
				setSources([]);
				setSourceView(null);
			}
			setStatus("Deleted project and its indexed chunks.");
		} catch (cause) {
			setError(describeError(cause));
		} finally {
			setBusy(false);
		}
	}

	async function handlePreview(pickMode: "files" | "folder") {
		if (!selectedProjectId || busy) return;
		setBusy(true);
		setError("");
		setStatus("Scanning selected files…");
		try {
			const result = await previewProjectImport({ pickMode });
			setPreview(result);
			setExcluded(new Set());
			setStatus(
				`Preview ready: ${result.included.length} file(s) ready, ${result.skipped.length} skipped.`,
			);
		} catch (cause) {
			const msg = cause instanceof Error ? cause.message : String(cause);
			setStatus(msg === "Cancelled" ? "Import cancelled." : "");
			if (msg !== "Cancelled") setError(describeError(cause));
		} finally {
			setBusy(false);
		}
	}

	async function handleImport() {
		if (!selectedProjectId || !preview || busy) return;
		setBusy(true);
		setError("");
		setStatus("Indexing approved documents…");
		try {
			const report = await importProjectSources(
				selectedProjectId,
				preview.selectedPaths,
				Array.from(excluded),
			);
			setPreview(null);
			setExcluded(new Set());
			await refreshProjects();
			await refreshSources(selectedProjectId);
			setStatus(
				`Indexed ${report.importedCount} document(s) (${report.chunkCount} chunks).`,
			);
		} catch (cause) {
			setError(describeError(cause));
			setStatus("");
		} finally {
			setBusy(false);
		}
	}

	async function handleOpenSource(source: ProjectSource) {
		if (!selectedProjectId || busy) return;
		setError("");
		try {
			const view = await openProjectSource(selectedProjectId, source.id);
			setSourceView(view);
		} catch (cause) {
			setError(describeError(cause));
		}
	}

	const selectedProject =
		projects.find((p) => p.id === selectedProjectId) ?? null;

	return (
		<section className="projects" aria-labelledby="projects-title">
			<div className="projects-rail">
				<div className="projects-rail-card">
					<div className="projects-rail-head">
						<h2 id="projects-title">Projects</h2>
						<button
							type="button"
							className="projects-icon-btn"
							title="Refresh projects"
							disabled={loading || busy}
							onClick={refreshProjects}
						>
							<svg
								width="15"
								height="15"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.9"
								strokeLinecap="round"
								strokeLinejoin="round"
								aria-hidden="true"
							>
								<path d="M21 12a9 9 0 1 1-2.64-6.36" />
								<path d="M21 3v6h-6" />
							</svg>
							<span className="sr-only">Refresh projects</span>
						</button>
					</div>

					<form className="projects-create-row" onSubmit={handleCreate}>
						<label htmlFor="project-name" className="sr-only">
							New project
						</label>
						<input
							ref={nameInputRef}
							id="project-name"
							type="text"
							placeholder="New project…"
							value={newName}
							maxLength={128}
							disabled={busy}
							onChange={(event) => setNewName(event.currentTarget.value)}
						/>
						<Button
							variant="primary"
							type="submit"
							className="projects-create-btn"
							title="Create project"
							disabled={busy || !newName.trim()}
						>
							<svg
								width="16"
								height="16"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="2.2"
								strokeLinecap="round"
								aria-hidden="true"
							>
								<path d="M12 5v14M5 12h14" />
							</svg>
							<span className="sr-only">Create project</span>
						</Button>
					</form>

					{loading && (
						<p className="source-meta" role="status">
							Loading projects…
						</p>
					)}

					<ul className="projects-list" aria-label="Project list">
						<li>
							<button
								type="button"
								className="projects-row-btn"
								aria-pressed={selectedProjectId === null}
								onClick={() => onSelectProject(null)}
							>
								<svg
									width="15"
									height="15"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth="1.8"
									strokeLinecap="round"
									strokeLinejoin="round"
									aria-hidden="true"
								>
									<circle cx="12" cy="12" r="9" />
									<path d="m8 12 8 0" />
								</svg>
								<span className="projects-row-label">No project</span>
							</button>
						</li>
						{projects.map((project) => (
							<li key={project.id}>
								<button
									type="button"
									className="projects-row-btn"
									aria-pressed={project.id === selectedProjectId}
									onClick={() => onSelectProject(project)}
								>
									<svg
										width="15"
										height="15"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.8"
										strokeLinecap="round"
										strokeLinejoin="round"
										aria-hidden="true"
									>
										<path d="M3 7V5a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
									</svg>
									<span className="projects-row-label">
										{project.name}
										<span className="projects-row-count">
											{" "}
											({project.documentCount})
										</span>
									</span>
								</button>
								{confirmDelete === project.id ? (
									<div className="projects-confirm-row">
										<Button
											variant="destructive"
											disabled={busy}
											onClick={() => handleDelete(project.id)}
										>
											Confirm delete
										</Button>
										<Button
											variant="quiet"
											disabled={busy}
											onClick={() => setConfirmDelete(null)}
										>
											Cancel
										</Button>
									</div>
								) : (
									<Button
										variant="quiet"
										className="projects-delete-trigger"
										disabled={busy}
										aria-label={`Delete ${project.name}`}
										title={`Delete ${project.name}`}
										onClick={() => setConfirmDelete(project.id)}
									>
										<svg
											width="14"
											height="14"
											viewBox="0 0 24 24"
											fill="none"
											stroke="currentColor"
											strokeWidth="1.8"
											strokeLinecap="round"
											strokeLinejoin="round"
											aria-hidden="true"
										>
											<path d="M3 6h18" />
											<path d="M8 6V4h8v2" />
											<path d="M19 6l-1 14H6L5 6" />
										</svg>
										<span className="sr-only">Delete</span>
									</Button>
								)}
							</li>
						))}
					</ul>
				</div>
			</div>

			<div className="projects-detail">
				{error && (
					<p className="projects-error" role="alert">
						{error}
					</p>
				)}
				{status && (
					<p className="projects-status" role="status">
						{status}
					</p>
				)}

				{selectedProject ? (
					<>
						<div className="projects-hero-bar">
							<div className="projects-hero-identity">
								<span className="projects-hero-badge" aria-hidden="true">
									<svg
										width="20"
										height="20"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.9"
										strokeLinecap="round"
										strokeLinejoin="round"
										aria-hidden="true"
									>
										<path d="M3 7V5a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
									</svg>
								</span>
								<div>
									<h3>{selectedProject.name}</h3>
									<p className="source-meta">
										{selectedProject.documentCount} indexed{" "}
										{selectedProject.documentCount === 1
											? "document"
											: "documents"}{" "}
										available for local chat citations
									</p>
								</div>
							</div>
							<div className="projects-actions">
								<Button disabled={busy} onClick={() => handlePreview("files")}>
									Add files…
								</Button>
								<Button
									variant="primary"
									disabled={busy}
									onClick={() => handlePreview("folder")}
								>
									Add folder…
								</Button>
							</div>
						</div>

						{preview && (
							<section className="project-preview" aria-label="Import preview">
								<div className="projects-section-head">
									<h3>Import preview</h3>
									<p className="source-meta">
										{preview.included.length} ready (
										{preview.totalBytes.toLocaleString()} bytes) ·{" "}
										{preview.skipped.length} skipped
										{preview.truncated ? " · Truncated at 200 files" : ""}
									</p>
								</div>
								{preview.included.length > 0 && (
									<ul aria-label="Files to import">
										{preview.included.map((item) => {
											const isExcluded = excluded.has(item.relativePath);
											return (
												<li key={item.relativePath}>
													<label>
														<input
															type="checkbox"
															checked={!isExcluded}
															onChange={() => {
																setExcluded((prev) => {
																	const next = new Set(prev);
																	if (next.has(item.relativePath)) {
																		next.delete(item.relativePath);
																	} else {
																		next.add(item.relativePath);
																	}
																	return next;
																});
															}}
														/>
														<span className="filename">
															{item.relativePath}
														</span>
														<span className="source-meta">
															({item.mediaType}, {item.bytes} B)
														</span>
													</label>
												</li>
											);
										})}
									</ul>
								)}
								{preview.skipped.length > 0 && (
									<ul aria-label="Skipped files">
										{preview.skipped.map((item) => (
											<li
												key={`${item.relativePath}-${item.reason}`}
												className="project-skipped-row"
											>
												<span className="filename">{item.relativePath}</span>
												<span className="project-skip-tag">
													{skipLabels[item.reason]}
												</span>
											</li>
										))}
									</ul>
								)}
								<div className="preview-actions">
									<Button
										variant="primary"
										disabled={
											busy ||
											preview.included.every((item) =>
												excluded.has(item.relativePath),
											)
										}
										onClick={handleImport}
									>
										Confirm import
									</Button>
									<Button
										variant="quiet"
										disabled={busy}
										onClick={() => {
											setPreview(null);
											setExcluded(new Set());
										}}
									>
										Discard preview
									</Button>
								</div>
							</section>
						)}

						<section className="project-sources" aria-label="Indexed sources">
							<div className="projects-section-head">
								<h3>Indexed sources ({sources.length})</h3>
							</div>
							{sources.length === 0 ? (
								<div className="project-sources-empty">
									<svg
										width="30"
										height="30"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.5"
										strokeLinecap="round"
										strokeLinejoin="round"
										aria-hidden="true"
									>
										<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
										<path d="M14 2v6h6" />
										<path d="M12 18v-6" />
										<path d="M9 15h6" />
									</svg>
									<strong>Add your first source</strong>
									<p>
										Supports Markdown, plain text, source code, PDF, and DOCX.
										You review included and skipped files before indexing.
									</p>
								</div>
							) : (
								<ul>
									{sources.map((source) => (
										<li key={source.id} className="project-source-row">
											<div className="project-source-info">
												<span className="project-type-badge" aria-hidden="true">
													{shortTypeBadge(
														source.mediaType,
														source.relativePath,
													)}
												</span>
												<div className="project-source-copy">
													<span className="filename">
														{source.relativePath}
													</span>
													<span className="source-meta">
														{source.mediaType} ·{" "}
														{source.pageCount
															? `${source.pageCount} p. · `
															: ""}
														{source.lineCount} lines · {source.chunkCount}{" "}
														chunks
													</span>
												</div>
											</div>
											<Button onClick={() => handleOpenSource(source)}>
												Preview source
											</Button>
										</li>
									))}
								</ul>
							)}
						</section>
					</>
				) : (
					!sourceView && (
						<div className="projects-empty-detail">
							<span className="projects-hero-icon" aria-hidden="true">
								<svg
									width="28"
									height="28"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth="1.6"
									strokeLinecap="round"
									strokeLinejoin="round"
									aria-hidden="true"
								>
									<path d="M3 7V5a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
									<path d="M9 13h6" />
								</svg>
							</span>
							<div className="projects-empty-copy">
								<span className="projects-empty-subtitle">
									No project selected
								</span>
								<h3>Local knowledge base</h3>
								<p>
									Group local docs, notes, PDFs, or source files into a project
									so Qevu answers with verifiable line-level citations.
								</p>
							</div>
							<Button
								variant="primary"
								onClick={() => nameInputRef.current?.focus()}
							>
								New project
							</Button>
							<div className="projects-feature-strip">
								<div className="projects-feature-item">
									<strong>Preview first</strong>
									<span>
										Review every included and skipped file before anything is
										indexed.
									</span>
								</div>
								<div className="projects-feature-item">
									<strong>Stays on device</strong>
									<span>
										Indexed in local SQLite + FTS5 with zero cloud uploads.
									</span>
								</div>
								<div className="projects-feature-item">
									<strong>Verifiable citations</strong>
									<span>
										Click a citation in Chat to jump straight to its source
										lines.
									</span>
								</div>
							</div>
						</div>
					)
				)}

				{sourceView && (
					<section className="source-viewer" aria-label="Source preview">
						<div className="projects-section-head">
							<h3>Source: {sourceView.document.relativePath}</h3>
							<Button
								variant="quiet"
								onClick={() => {
									setSourceView(null);
									onClearCitationTarget?.();
								}}
							>
								Close preview
							</Button>
						</div>
						<p className="source-meta">
							SHA-256 {sourceView.document.contentHash.slice(0, 16)}… ·{" "}
							{sourceView.document.lineCount} lines
							{sourceView.highlightedLineStart
								? ` · Highlighted ${formatLocation(
										sourceView.highlightedPage,
										sourceView.highlightedLineStart,
										sourceView.highlightedLineEnd ??
											sourceView.highlightedLineStart,
									)}`
								: ""}
						</p>
						<ul>
							{sourceView.chunks.map((chunk) => {
								const highlighted =
									sourceView.highlightedLineStart !== null &&
									chunk.lineStart <=
										(sourceView.highlightedLineEnd ??
											sourceView.highlightedLineStart) &&
									chunk.lineEnd >= sourceView.highlightedLineStart &&
									(sourceView.highlightedPage === null ||
										chunk.page === sourceView.highlightedPage);
								return (
									<li
										key={chunk.ordinal}
										className="source-chunk"
										data-highlighted={highlighted ? "true" : undefined}
									>
										<div className="source-meta">
											{formatLocation(
												chunk.page,
												chunk.lineStart,
												chunk.lineEnd,
											)}
										</div>
										<pre>{chunk.text}</pre>
									</li>
								);
							})}
						</ul>
					</section>
				)}
			</div>
		</section>
	);
}

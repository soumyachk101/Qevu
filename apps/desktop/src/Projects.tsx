/**
 * [INPUT]: The projects IPC adapter manages scoped project documents, previews, and source viewers.
 * [OUTPUT]: A project library, active-project selection, import previews with excludes, and a viewer for cited sources.
 * [POS]: Local knowledge-base panel integrated with Chat's selected project and citation links.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useState } from "react";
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
import { SettingsNotice } from "./SettingsNotice";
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
			<div className="projects-heading">
				<div className="pref-copy">
					<h4 id="projects-title" tabIndex={-1}>
						Project library
					</h4>
					<p>Create a project to group documents you want to use together.</p>
				</div>
				<button
					type="button"
					disabled={loading || busy}
					onClick={refreshProjects}
				>
					Refresh projects
				</button>
			</div>

			<form className="projects-form" onSubmit={handleCreate}>
				<label htmlFor="project-name">New project</label>
				<input
					id="project-name"
					placeholder="e.g. Research notes"
					type="text"
					value={newName}
					maxLength={128}
					disabled={busy}
					onChange={(event) => setNewName(event.currentTarget.value)}
				/>
				<button type="submit" disabled={busy || !newName.trim()}>
					Create project
				</button>
			</form>

			{loading && <SettingsNotice>Loading projects…</SettingsNotice>}
			{error && <SettingsNotice kind="error">{error}</SettingsNotice>}
			{status && <SettingsNotice>{status}</SettingsNotice>}

			<div className="pref-copy">
				<h4 id="settings-active-project-heading" tabIndex={-1}>
					Active project
				</h4>
				<p>
					{!loading && !error && projects.length === 0
						? "Your library is empty. Create a project above to add sources."
						: "Choose a project for chat, or select No project to chat without these sources."}
				</p>
			</div>
			<ul className="projects-list" aria-label="Project list">
				<li>
					<button
						type="button"
						aria-pressed={selectedProjectId === null}
						onClick={() => onSelectProject(null)}
					>
						No project
					</button>
				</li>
				{projects.map((project) => (
					<li key={project.id}>
						<button
							type="button"
							aria-pressed={project.id === selectedProjectId}
							onClick={() => onSelectProject(project)}
						>
							{project.name} ({project.documentCount})
						</button>
						{confirmDelete === project.id ? (
							<>
								<button
									type="button"
									disabled={busy}
									onClick={() => handleDelete(project.id)}
								>
									Confirm delete
								</button>
								<button
									type="button"
									disabled={busy}
									onClick={() => setConfirmDelete(null)}
								>
									Cancel
								</button>
							</>
						) : (
							<button
								type="button"
								disabled={busy}
								aria-label={`Delete ${project.name}`}
								onClick={() => setConfirmDelete(project.id)}
							>
								Delete
							</button>
						)}
					</li>
				))}
			</ul>

			{selectedProject && (
				<>
					<div className="projects-actions">
						<button
							type="button"
							disabled={busy}
							onClick={() => handlePreview("files")}
						>
							Add files…
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => handlePreview("folder")}
						>
							Add folder…
						</button>
					</div>

					{preview && (
						<section className="project-preview" aria-label="Import preview">
							<h3>Import preview</h3>
							<p className="source-meta">
								{preview.included.length} ready (
								{preview.totalBytes.toLocaleString()} bytes) ·{" "}
								{preview.skipped.length} skipped
								{preview.truncated ? " · Truncated at 200 files" : ""}
							</p>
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
													/>{" "}
													<span className="filename">{item.relativePath}</span>{" "}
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
										<li key={`${item.relativePath}-${item.reason}`}>
											<span className="filename">{item.relativePath}</span>{" "}
											<span className="source-meta">
												· {skipLabels[item.reason]}
											</span>
										</li>
									))}
								</ul>
							)}
							<div className="preview-actions">
								<button
									type="button"
									disabled={
										busy ||
										preview.included.every((item) =>
											excluded.has(item.relativePath),
										)
									}
									onClick={handleImport}
								>
									Confirm import
								</button>
								<button
									type="button"
									disabled={busy}
									onClick={() => {
										setPreview(null);
										setExcluded(new Set());
									}}
								>
									Discard preview
								</button>
							</div>
						</section>
					)}

					<section className="project-sources" aria-label="Indexed sources">
						<h3>Indexed sources ({sources.length})</h3>
						{sources.length === 0 ? (
							<p className="source-meta">
								No sources indexed in this project yet.
							</p>
						) : (
							<ul>
								{sources.map((source) => (
									<li key={source.id}>
										<div>
											<span className="filename">{source.relativePath}</span>{" "}
											<span className="source-meta">
												· {source.mediaType} ·{" "}
												{source.pageCount ? `${source.pageCount} p. · ` : ""}
												{source.lineCount} lines · {source.chunkCount} chunks
											</span>
										</div>
										<button
											type="button"
											onClick={() => handleOpenSource(source)}
										>
											Preview source
										</button>
									</li>
								))}
							</ul>
						)}
					</section>
				</>
			)}

			{sourceView && (
				<section className="source-viewer" aria-label="Source preview">
					<div className="projects-heading">
						<h3>Source: {sourceView.document.relativePath}</h3>
						<button
							type="button"
							onClick={() => {
								setSourceView(null);
								onClearCitationTarget?.();
							}}
						>
							Close preview
						</button>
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
										{formatLocation(chunk.page, chunk.lineStart, chunk.lineEnd)}
									</div>
									<pre>{chunk.text}</pre>
								</li>
							);
						})}
					</ul>
				</section>
			)}
		</section>
	);
}

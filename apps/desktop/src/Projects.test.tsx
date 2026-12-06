// @vitest-environment jsdom
/**
 * [INPUT]: Native command fixtures drive Projects through create, preview-with-exclude, import, source view, and delete.
 * [OUTPUT]: Verifies preview-before-index, skipped reason rendering, highlighted citations, and project deletion.
 * [POS]: Exercises Projects UI and lib/ipc/projects at the Tauri invoke boundary.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
	ImportPreview,
	Project,
	ProjectSource,
	SourceView,
} from "./lib/ipc/projects";
import { Projects } from "./Projects";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const native = vi.mocked(invoke);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

let projects: Project[];
let sources: Record<string, ProjectSource[]>;
let previewFixture: ImportPreview;
let sourceViewFixture: SourceView;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);

	projects = [];
	sources = {};
	previewFixture = {
		selectedPaths: ["/workspace/repo"],
		included: [
			{
				path: "/workspace/repo/README.md",
				relativePath: "README.md",
				displayName: "README.md",
				mediaType: "text/markdown",
				bytes: 120,
			},
			{
				path: "/workspace/repo/notes.txt",
				relativePath: "notes.txt",
				displayName: "notes.txt",
				mediaType: "text/plain",
				bytes: 80,
			},
		],
		skipped: [
			{
				relativePath: ".env",
				displayName: ".env",
				reason: "secret",
			},
			{
				relativePath: "escape.txt",
				displayName: "escape.txt",
				reason: "symlink",
			},
		],
		totalBytes: 200,
		truncated: false,
	};
	sourceViewFixture = {
		document: {
			id: "doc-1",
			projectId: "proj-1",
			displayName: "README.md",
			relativePath: "README.md",
			mediaType: "text/markdown",
			contentHash: "abcdef1234567890abcdef",
			byteSize: 120,
			pageCount: null,
			lineCount: 12,
			chunkCount: 1,
			status: "ready",
			createdAt: 10,
		},
		chunks: [
			{
				ordinal: 1,
				page: null,
				lineStart: 1,
				lineEnd: 12,
				text: "Qevu local retrieval runs offline.",
				contentHash: "11112222",
			},
		],
		highlightedPage: null,
		highlightedLineStart: 3,
		highlightedLineEnd: 6,
	};

	native.mockReset();
	native.mockImplementation(async (name, args) => {
		const input = (args ?? {}) as Record<string, unknown>;
		switch (name) {
			case "project_list":
				return projects;
			case "project_create": {
				const created: Project = {
					id: "proj-1",
					name: String(input.name),
					createdAt: 1,
					updatedAt: 1,
					documentCount: 0,
				};
				projects = [created, ...projects];
				sources[created.id] = [];
				return created;
			}
			case "project_preview":
				return previewFixture;
			case "project_import": {
				const pid = String(input.projectId);
				const excludes = (input.excludes as string[]) ?? [];
				expect(excludes).toEqual(["notes.txt"]);
				sources[pid] = [sourceViewFixture.document];
				projects = projects.map((p) =>
					p.id === pid ? { ...p, documentCount: 1 } : p,
				);
				return {
					importedCount: 1,
					replacedCount: 0,
					chunkCount: 1,
					skipped: previewFixture.skipped,
					failed: [],
				};
			}
			case "project_sources":
				return sources[String(input.projectId)] ?? [];
			case "project_source_open":
				return sourceViewFixture;
			case "project_delete": {
				const pid = String(input.projectId);
				projects = projects.filter((p) => p.id !== pid);
				delete sources[pid];
				return;
			}
			default:
				throw new Error(`Unexpected project command: ${name}`);
		}
	});
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

function button(label: string) {
	const found = Array.from(container.querySelectorAll("button")).find(
		(b) => b.textContent?.trim() === label,
	);
	if (!found) throw new Error(`Missing button: ${label}`);
	return found;
}

it("creates a project, previews with excludes, imports, previews source, and deletes cleanly", async () => {
	let selected: string | null = null;
	const renderPanel = async () => {
		await act(async () =>
			root.render(
				<Projects
					selectedProjectId={selected}
					onSelectProject={(project) => {
						selected = project?.id ?? null;
					}}
				/>,
			),
		);
	};

	await renderPanel();

	const input = container.querySelector<HTMLInputElement>("#project-name");
	if (!input) throw new Error("Missing project name input");
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, "CoreDocs");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => button("Create project").click());
	await renderPanel();

	expect(container.textContent).toContain("CoreDocs (0)");

	await act(async () => button("Add folder…").click());
	expect(container.textContent).toContain("Import preview");
	expect(container.textContent).toContain("Secret pattern rejected");
	expect(container.textContent).toContain("Rejected symlink");

	// Exclude notes.txt before confirming import.
	const checkboxes = container.querySelectorAll<HTMLInputElement>(
		'.project-preview input[type="checkbox"]',
	);
	expect(checkboxes).toHaveLength(2);
	await act(async () => checkboxes[1].click());
	await act(async () => button("Confirm import").click());

	expect(container.textContent).toContain("Indexed 1 document(s) (1 chunks).");
	expect(container.textContent).toContain("Indexed sources (1)");

	await act(async () => button("Preview source").click());
	expect(container.textContent).toContain("Source: README.md");
	expect(container.textContent).toContain("Qevu local retrieval runs offline.");
	expect(
		container.querySelector('.source-chunk[data-highlighted="true"]'),
	).not.toBeNull();

	await act(async () => button("Delete").click());
	await act(async () => button("Confirm delete").click());
	expect(native).toHaveBeenCalledWith("project_delete", {
		projectId: "proj-1",
	});
	expect(container.textContent).toContain(
		"Deleted project and its indexed chunks.",
	);
});

it("opens a cited source automatically when citationTarget changes", async () => {
	await act(async () =>
		root.render(
			<Projects
				selectedProjectId={null}
				onSelectProject={() => {}}
				citationTarget={{
					projectId: "proj-1",
					documentId: "doc-1",
					page: null,
					lineStart: 3,
					lineEnd: 6,
				}}
			/>,
		),
	);
	expect(native).toHaveBeenCalledWith("project_source_open", {
		projectId: "proj-1",
		documentId: "doc-1",
		lineStart: 3,
		lineEnd: 6,
	});
	expect(container.textContent).toContain("Highlighted Lines 3–6");
});

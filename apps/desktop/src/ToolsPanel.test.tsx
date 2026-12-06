// @vitest-environment jsdom
/**
 * [INPUT]: Mocked tool IPC transport drives ToolsPanel approval, denial and file selection flows.
 * [OUTPUT]: Verifies explicit scope preview, denial blocking execution, and approved result rendering.
 * [POS]: Frontend boundary test for LUM-11 permission-gated tools.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToolsPanel } from "./ToolsPanel";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const native = vi.mocked(invoke);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	native.mockReset();
	native.mockImplementation(async (command, args) => {
		switch (command) {
			case "tools_list":
				return [
					{
						name: "calculator",
						description: "calc",
						permissionClass: "deterministicCompute",
						deadlineMs: 2000,
						resultSizeLimit: 32768,
						maxIterations: 3,
					},
				];
			case "tools_selected_files":
				return [{ id: "file-1", displayName: "notes.txt", byteLen: 42 }];
			case "tools_preview":
				return {
					toolName: "calculator",
					permissionClass: "deterministicCompute",
					scope: "In-memory arithmetic evaluation",
					action: "Evaluate 2 + 3 * 4",
					deadlineMs: 2000,
					resultSizeLimit: 32768,
				};
			case "tools_execute": {
				const input = args as { approved: boolean };
				if (!input.approved) {
					throw new Error('{"error":"permission_denied"}');
				}
				return {
					toolName: "calculator",
					output: { formatted: "14" },
					outputText: '{"formatted":"14"}',
					truncated: false,
					elapsedMs: 1,
				};
			}
			default:
				throw new Error(`Unexpected command ${command}`);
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
		(node) => node.textContent === label,
	);
	if (!found) throw new Error(`Missing button ${label}`);
	return found;
}

it("previews scope and respects explicit denial and approval", async () => {
	await act(async () => root.render(<ToolsPanel />));
	expect(container.textContent).toContain("notes.txt (42 bytes)");

	await act(async () => button("Review tool action").click());
	expect(container.textContent).toContain(
		"Scope: In-memory arithmetic evaluation",
	);
	expect(container.textContent).toContain("Action: Evaluate 2 + 3 * 4");

	await act(async () => button("Deny").click());
	expect(native).toHaveBeenCalledWith("tools_execute", {
		proposal: { name: "calculator", arguments: { expression: "2 + 3 * 4" } },
		approved: false,
	});
	expect(container.textContent).toContain("Tool denied.");
	expect(container.querySelector(".tools-result")).toBeNull();

	await act(async () => button("Review tool action").click());
	await act(async () => button("Approve").click());
	expect(container.querySelector(".tools-result")?.textContent).toContain("14");
});

// @vitest-environment jsdom
/**
 * [INPUT]: MessageContent receives assistant text and a browser clipboard fixture.
 * [OUTPUT]: DOM fixtures cover partial fences, copy results and inert model output.
 * [POS]: Exercises the renderer at the same boundary used by live and saved chat.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessageContent } from "./MessageContent";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const writeText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("navigator", { clipboard: { writeText } });
	writeText.mockReset().mockResolvedValue(undefined);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

async function show(text: string, streaming = false) {
	await act(async () => {
		root.render(<MessageContent text={text} streaming={streaming} />);
	});
}

async function copy() {
	const button = container.querySelector("button");
	if (!button) throw new Error("Missing Copy code button");
	expect(button.textContent).toBe("Copy code");
	await act(async () => button.click());
}

it("renders paragraphs, lists and inline code", async () => {
	await show("Use `local` mode.\n\n- Offline\n- Private");
	expect(container.querySelector("p code")?.textContent).toBe("local");
	expect(container.querySelectorAll("ul li")).toHaveLength(2);
});

it("renders an open streamed fence and copies the completed block verbatim", async () => {
	const opening = "```ts\r\n";
	const partial = '\tconst label = "ok";  ';
	await show(opening + partial, true);
	expect(container.querySelector("pre code")?.textContent).toBe(partial);
	expect(container.querySelector(".code-keyword")?.textContent).toBe("const");
	await copy();
	expect(writeText).toHaveBeenLastCalledWith(partial);

	const complete = `${partial}\r\n\r\n`;
	await show([opening, complete, "```"].join(""));
	await copy();
	expect(writeText).toHaveBeenLastCalledWith(complete);
	expect(container.querySelector('[role="status"]')?.textContent).toBe(
		"Copied.",
	);
});

it("keeps malformed Markdown visible", async () => {
	const malformed = "an unmatched [label]( and `unfinished";
	await show(malformed);
	expect(container.textContent).toBe(malformed);
});

it("renders destinations and HTML as inert text", async () => {
	await show(
		[
			"[Docs](https://example.invalid/docs)",
			"![preview](https://example.invalid/image)",
			"[Open](tauri://localhost/privileged)",
			"[Script](javascript:alert(1))",
			'<img src="https://example.invalid/tracker" onerror="alert(1)">',
			'<iframe src="https://example.invalid/frame"></iframe>',
		].join("\n\n"),
	);
	for (const element of container.querySelectorAll("*")) {
		expect(["DIV", "P", "SPAN"]).toContain(element.tagName);
		expect(
			element.getAttributeNames().filter((name) => name !== "class"),
		).toEqual([]);
	}
	expect(container.textContent).toContain(
		"Docs (https://example.invalid/docs)",
	);
	expect(container.textContent).toContain(
		"preview (https://example.invalid/image)",
	);
	expect(container.textContent).toContain("tauri://localhost/privileged");
	expect(container.textContent).toContain("<iframe");
	expect(writeText).not.toHaveBeenCalled();
});

it("reports clipboard refusal and leaves the code available for selection", async () => {
	writeText.mockRejectedValue(new Error("Clipboard denied"));
	await show("```\n  keep these spaces  \n```");
	await copy();
	expect(container.querySelector('[role="status"]')?.textContent).toContain(
		"Copy failed",
	);
	expect(container.querySelector("pre")?.textContent).toBe(
		"  keep these spaces  \n",
	);
});

it("preserves oversized messages as plain text", async () => {
	const oversized = "- nested\n".repeat(5000);
	await show(oversized);
	expect(container.textContent).toBe(oversized);
	expect(container.querySelector("li")).toBeNull();
});

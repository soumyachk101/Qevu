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

it("neutralizes adversarial XSS payloads, unsafe link schemes, and raw HTML across contexts", async () => {
	const refId = "xss";
	const colon = String.fromCharCode(58);
	const refPayload = [
		`[RefLink][${refId}]`,
		"",
		`[${refId}]${colon} javascript${colon}alert(1)`,
	].join("\n");
	const payloads = [
		"[Click](javascript:alert(1))",
		"[Mixed](JaVaScRiPt:alert(document.cookie))",
		"[DataHTML](data:text/html,<script>alert(1)</script>)",
		"![SVG](data:image/svg+xml;base64," + "PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+)",
		"[VB](vbscript:msgbox(1))",
		"[LocalFile](file:///etc/passwd)",
		refPayload,
		"<javascript:alert(1)>",
		"<https://example.invalid/autolink>",
		"<script>alert(1)</script>",
		'<svg onload="alert(1)"><circle r="5"/></svg>',
		'<a href="javascript:alert(1)" onclick="alert(2)">raw anchor</a>',
		'<form action="https://example.invalid"><input name="leak" /></form>',
		"<style>body{display:none}</style>",
		'<meta http-equiv="refresh" content="0;url=https://example.invalid">',
		"> # [Quoted](javascript:alert(1)) <img src=x onerror=alert(1)>",
		"- **![img](data:text/html,xss)**",
		'```<script>alert(1)</script>\nconst safe = "ok";\n```',
	];
	await show(payloads.join("\n\n"));

	const forbiddenTags = new Set([
		"A",
		"IMG",
		"SCRIPT",
		"IFRAME",
		"SVG",
		"OBJECT",
		"EMBED",
		"FORM",
		"INPUT",
		"STYLE",
		"LINK",
		"META",
		"BASE",
	]);
	const forbiddenAttrs = new Set([
		"href",
		"src",
		"action",
		"formaction",
		"style",
	]);
	for (const element of container.querySelectorAll("*")) {
		expect(forbiddenTags.has(element.tagName)).toBe(false);
		for (const attr of element.getAttributeNames()) {
			expect(forbiddenAttrs.has(attr.toLowerCase())).toBe(false);
			expect(attr.toLowerCase().startsWith("on")).toBe(false);
		}
	}
	expect(container.textContent).toContain("Click (javascript:alert(1))");
	expect(container.textContent).toContain(
		"DataHTML (data:text/html,<script>alert(1)</script>)",
	);
	expect(container.textContent).toContain("SVG (data:image/svg+xml;base64,");
	expect(container.textContent).toContain("<script>alert(1)</script>");
	expect(container.textContent).toContain('<svg onload="alert(1)">');
	expect(container.querySelector("pre code")?.textContent).toBe(
		'const safe = "ok";\n',
	);
});

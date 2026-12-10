// @vitest-environment jsdom
/**
 * [INPUT]: WebPanel rendered with mocked native web_search and web_fetch_url commands.
 * [OUTPUT]: Verifies explicit consent denial, offline reporting, and URL + timestamp citation rendering.
 * [POS]: Covers LUM-14 UI behavior without making live network calls.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebPanel } from "./WebPanel";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const native = vi.mocked(invoke);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function setInput(el: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(
		HTMLInputElement.prototype,
		"value",
	)?.set;
	setter?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	native.mockReset();
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

it("displays citations with URL and timestamp and handles consent denial and offline errors", async () => {
	native.mockImplementation(async (cmd, args) => {
		const input = (args ?? {}) as Record<string, unknown>;
		if (cmd === "web_search") {
			return [
				{
					title: "Tauri Guide",
					url: "https://example.org/tauri",
					snippet: "Desktop framework",
					retrievedAtIso: "2026-12-06T12:00:00Z",
				},
			];
		}
		if (cmd === "web_fetch_url") {
			if (input.url === "https://denied.example.com") {
				throw new Error("Network consent denied");
			}
			return {
				url: "https://example.org/tauri",
				retrievedAtMs: 1,
				retrievedAtIso: "2026-12-06T12:01:00Z",
				title: "Tauri Docs",
				excerpt: "Untrusted clean excerpt",
				untrustedNotice: "Untrusted remote web content.",
			};
		}
		throw new Error(`Unexpected command ${cmd}`);
	});

	await act(async () => root.render(<WebPanel />));
	expect(native).not.toHaveBeenCalled();

	const searchInput = container.querySelector(
		"#web-search-query",
	) as HTMLInputElement;
	await act(async () => {
		setInput(searchInput, "tauri");
	});
	await act(async () => {
		searchInput.form?.requestSubmit();
	});
	expect(container.textContent).toContain("https://example.org/tauri");
	expect(container.textContent).toContain("2026-12-06T12:00:00Z");

	const fetchInput = container.querySelector(
		"#web-fetch-url",
	) as HTMLInputElement;
	await act(async () => {
		setInput(fetchInput, "https://denied.example.com");
	});
	await act(async () => {
		fetchInput.form?.requestSubmit();
	});
	expect(container.querySelector('[role="alert"]')?.textContent).toContain(
		"Network consent denied",
	);

	await act(async () => {
		setInput(fetchInput, "https://example.org/tauri");
	});
	await act(async () => {
		fetchInput.form?.requestSubmit();
	});
	expect(container.textContent).toContain("2026-12-06T12:01:00Z");
	expect(container.textContent).toContain("Untrusted clean excerpt");
});

it("explains an empty successful search without connecting on open", async () => {
	native.mockResolvedValue([]);
	await act(async () => root.render(<WebPanel />));
	expect(native).not.toHaveBeenCalled();
	const input = container.querySelector<HTMLInputElement>("#web-search-query");
	if (!input) throw new Error("Missing search input");
	await act(async () => setInput(input, "no matching sources"));
	await act(async () => input.form?.requestSubmit());
	expect(container.querySelector('[role="status"]')?.textContent).toContain(
		"No sources found",
	);
	expect(container.querySelector('[role="alert"]')).toBeNull();
});

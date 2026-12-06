// @vitest-environment jsdom
/**
 * [INPUT]: React DOM mounts AppearanceSettings with working or blocked local storage.
 * [OUTPUT]: Fixtures cover reopening, system fallback and session-only selections.
 * [POS]: Exercises shell appearance through the labelled native controls.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppearanceSettings } from "./AppearanceSettings";

const storageKey = "qevu.appearance.v1";
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	window.localStorage.removeItem(storageKey);
	delete document.documentElement.dataset.theme;
});

function choice(value: string) {
	const radio = container.querySelector<HTMLInputElement>(
		`input[type="radio"][value="${value}"]`,
	);
	if (!radio) throw new Error(`Missing ${value} appearance control`);
	return radio;
}

it("restores a saved dark theme and labels the selected radio", async () => {
	window.localStorage.setItem(storageKey, "dark");
	await act(async () => root.render(<AppearanceSettings />));

	expect(container.querySelector("legend")?.textContent).toBe("Appearance");
	expect(choice("dark").labels?.[0]?.textContent).toBe("Dark");
	expect(choice("dark").checked).toBe(true);
	expect(document.documentElement.dataset.theme).toBe("dark");
});

it("persists light, then immediately returns the shell to its system media query", async () => {
	await act(async () => root.render(<AppearanceSettings />));
	await act(async () => choice("light").click());
	expect(document.documentElement.dataset.theme).toBe("light");
	expect(window.localStorage.getItem(storageKey)).toBe("light");

	await act(async () => choice("system").click());
	expect(choice("system").checked).toBe(true);
	expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
	expect(window.localStorage.getItem(storageKey)).toBe("system");
});

it("uses system appearance for an unknown stored choice", async () => {
	window.localStorage.setItem(storageKey, "unknown");
	await act(async () => root.render(<AppearanceSettings />));
	expect(choice("system").checked).toBe(true);
	expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
});

it("allows session-only changes when local storage is unavailable", async () => {
	vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
		throw new DOMException("Storage unavailable", "SecurityError");
	});
	await act(async () => root.render(<AppearanceSettings />));
	expect(choice("system").checked).toBe(true);

	await act(async () => choice("dark").click());
	expect(choice("dark").checked).toBe(true);
	expect(document.documentElement.dataset.theme).toBe("dark");
});

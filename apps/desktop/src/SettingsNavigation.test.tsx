// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "./App";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("finds a Settings page by its controls and opens the match on Enter", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.mocked(invoke).mockImplementation(async (name) =>
		name === "app_info"
			? {
					productName: "Qevu",
					version: "0.2.2",
					platform: "macos",
					arch: "aarch64",
				}
			: [],
	);
	const node = document.body.appendChild(document.createElement("div"));
	const root = createRoot(node);
	try {
		await act(async () => root.render(<App />));
		const open = node.querySelector<HTMLButtonElement>(".sidebar-settings-btn");
		if (!open) throw Error("Missing Settings control");
		await act(async () => open.click());
		const search = node.querySelector<HTMLInputElement>("#settings-find-query");
		if (!search?.form) throw Error("Missing Settings search");
		const form = search.form;
		const set = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set;
		async function query(text: string) {
			await act(async () => {
				set?.call(search, text);
				search?.dispatchEvent(new Event("input", { bubbles: true }));
			});
		}

		await query("not a matching control");
		expect(node.querySelector(".settings-find-empty")).not.toBeNull();
		await act(async () => {
			search.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		expect(search.value).toBe("");
		expect(node.querySelectorAll(".settings-nav-item")).toHaveLength(8);

		await query("passphrase");
		expect(node.querySelectorAll(".settings-nav-item")).toHaveLength(1);
		await act(async () => {
			form.dispatchEvent(
				new Event("submit", { bubbles: true, cancelable: true }),
			);
		});
		expect(node.querySelector("#settings-title-backup")?.textContent).toBe(
			"Backup & recovery",
		);
		expect(document.activeElement?.id).toBe("settings-title-backup");
		expect(search.value).toBe("");

		const jump = [
			...node.querySelectorAll<HTMLButtonElement>(
				".settings-focus-rail button",
			),
		].find((button) => button.textContent?.startsWith("Restore backup"));
		if (!jump) throw Error("Missing restore shortcut");
		await act(async () => jump.click());
		expect(document.activeElement?.id).toBe("settings-restore-heading");
		expect(node.querySelector("#settings-title-backup")).not.toBeNull();
	} finally {
		await act(async () => root.unmount());
		node.remove();
		vi.unstubAllGlobals();
	}
});

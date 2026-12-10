// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "./App";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("returns keyboard focus to the control that opened Settings", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	vi.mocked(invoke).mockImplementation(async (command) =>
		command === "app_info"
			? {
					productName: "Qevu",
					version: "0.2.2",
					platform: "macos",
					arch: "aarch64",
				}
			: [],
	);
	try {
		await act(async () => root.render(<App />));
		const opener = container.querySelector<HTMLButtonElement>(
			".sidebar-settings-btn",
		);
		if (!opener) throw new Error("Missing Settings trigger");
		opener.focus();
		await act(async () => opener.click());
		const back =
			container.querySelector<HTMLButtonElement>(".settings-back-btn");
		if (!back) throw new Error("Missing Back to chat button");
		back.focus();
		await act(async () => back.click());
		expect(document.activeElement).toBe(opener);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

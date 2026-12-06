// @vitest-environment jsdom
/**
 * [INPUT]: React DOM renders App with an explicitly mocked IPC transport.
 * [OUTPUT]: Tests the retry control against a failed first request.
 * [POS]: Renderer interaction test at the native command boundary.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { App } from "./App";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("retries failed IPC and displays the returned host metadata", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	const root = createRoot(container);
	const fixture = {
		productName: "Qevu",
		version: "0.2.0",
		platform: "windows",
		arch: "x86_64",
	};
	vi.mocked(invoke)
		.mockRejectedValueOnce(new Error("IPC unavailable"))
		.mockResolvedValueOnce(fixture);
	try {
		await act(async () => root.render(<App />));
		const button = container.querySelector("button");
		expect(button?.textContent).toBe("Try again");
		await act(async () => button?.click());
		expect(container.querySelector("output")?.textContent).toBe(
			"Qevu 0.2.0 · windows (x86_64)",
		);
		expect(container.querySelector("button")).toBeNull();
		expect(invoke).toHaveBeenCalledTimes(2);
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
	}
});

/**
 * [INPUT]: Vitest supplies a mock transport for the Tauri command.
 * [OUTPUT]: Exercises command selection, metadata decoding, and failure.
 * [POS]: Unit coverage for the renderer's desktop metadata boundary.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { readAppInfo } from "./app-info";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("reads package information from app_info", async () => {
	const fixture = {
		productName: "fixture",
		version: "0.2.0",
		platform: "macos",
		arch: "aarch64",
	};
	vi.mocked(invoke).mockResolvedValueOnce(fixture);
	await expect(readAppInfo()).resolves.toEqual(fixture);
	expect(invoke).toHaveBeenCalledWith("app_info");
});

it.each([null, {}, { name: "fixture", version: "" }])(
	"rejects incomplete package information",
	async (fixture) => {
		vi.mocked(invoke).mockResolvedValueOnce(fixture);
		await expect(readAppInfo()).rejects.toThrow("Invalid desktop");
	},
);

it("propagates a failed desktop request", async () => {
	vi.mocked(invoke).mockRejectedValueOnce(new Error("unavailable"));
	await expect(readAppInfo()).rejects.toThrow("unavailable");
});

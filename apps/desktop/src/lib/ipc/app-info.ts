/**
 * [INPUT]: Tauri core invokes the Rust app_info command.
 * [OUTPUT]: readAppInfo resolves to validated package metadata.
 * [POS]: Renderer boundary for the desktop shell's read-only metadata.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";

export interface AppInfo {
	productName: string;
	platform: string;
	arch: string;
	version: string;
}

export async function readAppInfo(): Promise<AppInfo> {
	const info = await invoke<unknown>("app_info");
	if (typeof info !== "object" || info === null) {
		throw new Error("Invalid desktop package information");
	}
	const field = (key: string) => {
		const value: unknown = Reflect.get(info, key);
		if (typeof value !== "string" || !value.trim()) {
			throw new Error("Invalid desktop package information");
		}
		return value;
	};
	return {
		productName: field("productName"),
		version: field("version"),
		platform: field("platform"),
		arch: field("arch"),
	};
}

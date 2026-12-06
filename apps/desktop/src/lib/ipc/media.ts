/**
 * [INPUT]: Tauri invokes native vision capability inspection and PNG attachment staging.
 * [OUTPUT]: Typed helpers for vision capability gating, CSP-safe preview buffers, and attachment discard.
 * [POS]: Renderer never passes host filesystem paths or unverified image blobs to inference.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { invoke } from "@tauri-apps/api/core";

export interface VisionCapabilities {
	projectorInstalled: boolean;
	runtimeVisionReady: boolean;
	reason: string | null;
}

export interface StagedImageInfo {
	attachmentId: string;
	width: number;
	height: number;
	previewWidth: number;
	previewHeight: number;
	previewRgba: number[];
}

export function visionCapabilities() {
	return invoke<VisionCapabilities>("vision_capabilities");
}

export function pickAndPrepareImage() {
	return invoke<StagedImageInfo | null>("image_pick_and_prepare");
}

export function discardPreparedImage(attachmentId: string) {
	return invoke<void>("image_discard", { attachmentId });
}

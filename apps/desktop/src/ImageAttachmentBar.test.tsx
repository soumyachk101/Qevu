// @vitest-environment jsdom
/**
 * [INPUT]: ImageAttachmentBar rendered with unsupported vs qualified capability fixtures.
 * [OUTPUT]: Verifies explicit unsupported message, button disable state, and canvas preview controls.
 * [POS]: Ensures image mode never silently falls back to text when vision capability is absent.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ImageAttachmentBar } from "./ImageAttachmentBar";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

it("disables image attachment with clear reason when projector is absent", async () => {
	const onAttach = vi.fn();
	const onRemove = vi.fn();
	await act(async () =>
		root.render(
			<ImageAttachmentBar
				capabilities={{
					projectorInstalled: false,
					runtimeVisionReady: false,
					reason:
						"Optional Vision projector (gemma-4-E2B-it-mmproj.gguf) is not installed.",
				}}
				attachments={[]}
				disabled={false}
				error=""
				onAttach={onAttach}
				onRemove={onRemove}
			/>,
		),
	);
	const button = container.querySelector("button") as HTMLButtonElement;
	expect(button.disabled).toBe(true);
	expect(container.querySelector('[role="note"]')?.textContent).toContain(
		"gemma-4-E2B-it-mmproj.gguf",
	);
});

it("renders preview metadata and remove control when vision is qualified", async () => {
	const onAttach = vi.fn();
	const onRemove = vi.fn();
	await act(async () =>
		root.render(
			<ImageAttachmentBar
				capabilities={{
					projectorInstalled: true,
					runtimeVisionReady: true,
					reason: null,
				}}
				attachments={[
					{
						attachmentId: "img-1",
						width: 64,
						height: 32,
						previewWidth: 2,
						previewHeight: 2,
						previewRgba: new Array(16).fill(128),
					},
				]}
				disabled={false}
				error=""
				onAttach={onAttach}
				onRemove={onRemove}
			/>,
		),
	);
	const buttons = Array.from(container.querySelectorAll("button"));
	expect(buttons[0]?.disabled).toBe(false);
	expect(
		buttons[0]?.querySelector(".attach-file-icon svg path"),
	).not.toBeNull();
	await act(async () => buttons[0]?.click());
	expect(onAttach).toHaveBeenCalledTimes(1);
	expect(container.textContent).toContain("64×32 PNG (metadata stripped)");
	await act(async () => buttons[1]?.click());
	expect(onRemove).toHaveBeenCalledWith("img-1");
});

it("offers one-click Vision setup navigation when projector is missing", async () => {
	const onAttach = vi.fn();
	const onRemove = vi.fn();
	const onOpenSetup = vi.fn();
	await act(async () =>
		root.render(
			<ImageAttachmentBar
				capabilities={{
					projectorInstalled: false,
					runtimeVisionReady: false,
					reason:
						"Optional Vision projector (gemma-4-E2B-it-mmproj.gguf) is not installed.",
				}}
				attachments={[]}
				disabled={false}
				error=""
				onAttach={onAttach}
				onRemove={onRemove}
				onOpenSetup={onOpenSetup}
			/>,
		),
	);
	const setupBtn = container.querySelector(
		".attach-setup-btn",
	) as HTMLButtonElement | null;
	expect(setupBtn?.textContent).toBe("Set up Vision");
	await act(async () => setupBtn?.click());
	expect(onOpenSetup).toHaveBeenCalledTimes(1);
});

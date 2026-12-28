/**
 * [INPUT]: Native vision capabilities and staged PNG RGBA preview arrays.
 * [OUTPUT]: Explicit unsupported/disabled messaging and CSP-safe canvas thumbnail previews.
 * [POS]: Never simulates multimodal support or renders unverified data URLs under strict CSP.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useEffect, useRef } from "react";
import { AttachFileIcon, type AttachFileIconHandle } from "./AttachFileIcon";
import type { StagedImageInfo, VisionCapabilities } from "./lib/ipc/media";

function CanvasPreview({ image }: { image: StagedImageInfo }) {
	const canvas = useRef<HTMLCanvasElement>(null);

	useEffect(() => {
		if (typeof ImageData === "undefined") return;
		const ctx = canvas.current?.getContext("2d");
		if (!ctx) return;
		const pixels = new Uint8ClampedArray(image.previewRgba);
		if (pixels.length !== image.previewWidth * image.previewHeight * 4) return;
		ctx.putImageData(
			new ImageData(pixels, image.previewWidth, image.previewHeight),
			0,
			0,
		);
	}, [image]);

	return (
		<canvas
			ref={canvas}
			width={image.previewWidth}
			height={image.previewHeight}
			aria-label={`Image preview (${image.width}×${image.height})`}
		/>
	);
}

export function ImageAttachmentBar({
	capabilities,
	attachments,
	disabled,
	error,
	onAttach,
	onRemove,
	onOpenSetup,
}: {
	capabilities: VisionCapabilities | null;
	attachments: StagedImageInfo[];
	disabled: boolean;
	error: string;
	onAttach: () => void;
	onRemove: (attachmentId: string) => void;
	onOpenSetup?: () => void;
}) {
	const supported = Boolean(capabilities?.runtimeVisionReady);
	const iconRef = useRef<AttachFileIconHandle>(null);
	return (
		<div className="image-attachments">
			<button
				type="button"
				className="attach-file-btn"
				aria-label="Attach PNG image"
				title={
					supported
						? "Attach PNG image"
						: (capabilities?.reason ?? "Attach PNG image")
				}
				disabled={disabled || !supported}
				onClick={onAttach}
				onMouseEnter={() => {
					if (!disabled && supported) iconRef.current?.startAnimation();
				}}
				onMouseLeave={() => iconRef.current?.stopAnimation()}
			>
				<AttachFileIcon ref={iconRef} size={18} aria-hidden="true" />
				<span>Attach</span>
			</button>
			{!disabled && capabilities && !supported && onOpenSetup && (
				<button
					type="button"
					className="attach-setup-btn"
					onClick={onOpenSetup}
				>
					Set up Vision
				</button>
			)}
			{capabilities && !supported && capabilities.reason && (
				<span role="note" className="sr-only">
					{capabilities.reason}
				</span>
			)}
			{error && <p role="alert">{error}</p>}
			{attachments.length > 0 && (
				<ul>
					{attachments.map((image) => (
						<li key={image.attachmentId}>
							<CanvasPreview image={image} />
							<span>
								{image.width}×{image.height} PNG (metadata stripped)
							</span>
							<button
								type="button"
								disabled={disabled}
								onClick={() => onRemove(image.attachmentId)}
							>
								Remove image
							</button>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

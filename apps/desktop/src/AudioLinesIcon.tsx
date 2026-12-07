/**
 * [INPUT]: Optional size, className, active recording flag, and imperative animation ref handle.
 * [OUTPUT]: Renders the MIT-licensed Lucide Animated equalizer SVG with multi-speed CSS bar animation.
 * [POS]: Mic/Audio mode button icon in Chat composer and VoicePanel.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
// Adapted from Lucide Animated (https://lucide-animated.com), MIT License.
import { forwardRef, useImperativeHandle, useState } from "react";

export interface AudioLinesIconHandle {
	startAnimation: () => void;
	stopAnimation: () => void;
}

interface AudioLinesIconProps {
	className?: string;
	size?: number;
	active?: boolean;
}

const AudioLinesIcon = forwardRef<AudioLinesIconHandle, AudioLinesIconProps>(
	({ className, size = 20, active = false }, ref) => {
		const [animating, setAnimating] = useState(false);

		useImperativeHandle(ref, () => ({
			startAnimation: () => setAnimating(true),
			stopAnimation: () => setAnimating(false),
		}));

		return (
			<span
				aria-hidden="true"
				className={[
					"audio-lines-icon",
					active || animating ? "is-animating" : "",
					className,
				]
					.filter(Boolean)
					.join(" ")}
			>
				<svg
					fill="none"
					height={size}
					stroke="currentColor"
					strokeLinecap="round"
					strokeLinejoin="round"
					strokeWidth="2"
					viewBox="0 0 24 24"
					width={size}
					xmlns="http://www.w3.org/2000/svg"
					aria-hidden="true"
				>
					<path d="M2 10v3" />
					<path className="audio-line-1" d="M6 6v11" />
					<path className="audio-line-2" d="M10 3v18" />
					<path className="audio-line-3" d="M14 8v7" />
					<path className="audio-line-4" d="M18 5v13" />
					<path d="M22 10v3" />
				</svg>
			</span>
		);
	},
);

AudioLinesIcon.displayName = "AudioLinesIcon";

export { AudioLinesIcon };

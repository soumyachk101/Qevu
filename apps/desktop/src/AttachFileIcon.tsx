/**
 * [INPUT]: Optional size, className, and imperative animation ref handle.
 * [OUTPUT]: Renders the MIT-licensed Lucide Animated paperclip SVG (pqoqubbw) with CSS path-draw animation.
 * [POS]: Composer attachment trigger icon in ImageAttachmentBar. Zero external runtime dependencies under strict CSP.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
// Adapted from Lucide Animated (https://lucide-animated.com) — Author: dmytro (@pqoqubbw), MIT License.
import { forwardRef, useImperativeHandle, useState } from "react";

export interface AttachFileIconHandle {
	startAnimation: () => void;
	stopAnimation: () => void;
}

interface AttachFileIconProps {
	className?: string;
	size?: number;
}

const AttachFileIcon = forwardRef<AttachFileIconHandle, AttachFileIconProps>(
	({ className, size = 20 }, ref) => {
		const [animating, setAnimating] = useState(false);

		useImperativeHandle(ref, () => ({
			startAnimation: () => setAnimating(true),
			stopAnimation: () => setAnimating(false),
		}));

		return (
			<span
				aria-hidden="true"
				className={[
					"attach-file-icon",
					animating ? "is-animating" : "",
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
					<path
						pathLength={1}
						d="M6 7.90909V16C6 19.3137 8.68629 22 12 22V22C15.3137 22 18 19.3137 18 16V6C18 3.79086 16.2091 2 14 2V2C11.7909 2 10 3.79086 10 6V15.1818C10 16.2864 10.8954 17.1818 12 17.1818V17.1818C13.1046 17.1818 14 16.2864 14 15.1818V8"
					/>
				</svg>
			</span>
		);
	},
);

AttachFileIcon.displayName = "AttachFileIcon";

export { AttachFileIcon };

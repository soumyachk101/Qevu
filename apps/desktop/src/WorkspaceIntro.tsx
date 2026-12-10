/**
 * [INPUT]: Whether the workspace is in temporary mode.
 * [OUTPUT]: A reusable local-workspace introduction and decorative processor diagram.
 * [POS]: Shared by Qevu's first-run and empty conversation screens.
 */
export function WorkspaceIntro({ temporary }: { temporary: boolean }) {
	return (
		<div className="workspace-intro">
			<div className="workspace-intro-copy">
				<span className="chat-hero-badge">
					{temporary ? "Temporary session" : "On-device workspace"}
				</span>
				<h4>{temporary ? "Start with a clean slate." : "A space to think."}</h4>
				<p>
					{temporary
						? "Conversations in this session are not saved to your history."
						: "Chat with a local model or work through your project files. No cloud account needed."}
				</p>
			</div>
			<svg
				className="workspace-diagram"
				viewBox="0 0 280 196"
				aria-hidden="true"
				fill="none"
			>
				<path
					className="diagram-quiet"
					d="M0 98h280M150 0v196M18 30h246v136H18zM48 12v172m188-172v172M0 48h280M0 148h280"
				/>
				<rect
					className="diagram-quiet"
					x="72"
					y="21"
					width="156"
					height="154"
					rx="20"
					strokeDasharray="3 5"
				/>
				<path
					className="diagram-wire"
					d="M100 76H65L46 58H21m79 65H62l-22 24H8m194-73h32l24-24h22m-78 72h32l23 22h23M131 49V23l-13-13V0m52 148v22l14 14v12"
				/>
				<rect
					className="diagram-chip"
					x="100"
					y="48"
					width="102"
					height="102"
					rx="16"
				/>
				<rect
					className="diagram-quiet"
					x="108"
					y="56"
					width="86"
					height="86"
					rx="10"
				/>
				<circle className="diagram-node" cx="49" cy="58" r="3" />
				<circle className="diagram-node" cx="234" cy="122" r="3" />
				<circle className="diagram-node" cx="171" cy="170" r="3" />
				<path
					className="diagram-mark"
					d="M168 118a25 25 0 1 1 8-19c0 5-1 8-4 12m-11-5 20 20"
				/>
			</svg>
		</div>
	);
}

export function WorkspaceMark() {
	return (
		<svg
			className="workspace-mark"
			width="25"
			height="25"
			viewBox="0 0 24 24"
			fill="none"
			aria-hidden="true"
		>
			<rect width="24" height="24" rx="7" fill="currentColor" />
			<path
				d="M14.8 15.7a5 5 0 1 1 1.7-3.8c0 1-.2 1.6-.8 2.5m-2.1-.9 4.1 4.1"
				stroke="var(--accent-contrast)"
				strokeWidth="1.65"
				strokeLinecap="round"
			/>
		</svg>
	);
}

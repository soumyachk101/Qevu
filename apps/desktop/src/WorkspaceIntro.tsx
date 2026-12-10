/**
 * [INPUT]: The active privacy mode.
 * [OUTPUT]: The composer greeting and reusable Qevu mark.
 * [POS]: Empty chats and settings navigation.
 */
export function WorkspaceIntro({ temporary }: { temporary: boolean }) {
	return (
		<div className="workspace-intro">
			<h3>{temporary ? "Temporary chat" : "What’s on your mind?"}</h3>
			{temporary && (
				<p>Messages in this session aren’t saved to your history.</p>
			)}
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

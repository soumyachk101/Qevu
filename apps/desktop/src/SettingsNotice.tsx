/**
 * Shared Settings feedback keeps the reason and recovery action together.
 */
import type { ReactNode } from "react";

export function SettingsNotice({
	kind = "info",
	children,
	retry,
	live = true,
}: {
	kind?: "info" | "error" | "success" | "warning";
	children: ReactNode;
	retry?: () => void;
	live?: boolean;
}) {
	return (
		<div className="settings-notice" data-kind={kind}>
			<p role={kind === "error" ? "alert" : live ? "status" : "note"}>
				<span className="settings-notice-icon" aria-hidden="true">
					{kind === "success" ? "✓" : kind === "info" ? "i" : "!"}
				</span>
				<span>{children}</span>
			</p>
			{retry && (
				<button type="button" onClick={retry}>
					Try again
				</button>
			)}
		</div>
	);
}

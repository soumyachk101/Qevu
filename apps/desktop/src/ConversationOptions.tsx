/**
 * [INPUT]: ChatWorkspace supplies branch selection, export state and native action callbacks.
 * [OUTPUT]: ConversationOptions shows project and branch context with a compact export menu and plaintext preview.
 * [POS]: ChatWorkspace retains branch selection when the menu closes or focus leaves.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useEffect, useRef } from "react";
import type { Branch, ExportPayload } from "./lib/ipc/backup";
import { Button, Select } from "./ui/primitives";

interface OptionsProps {
	id: string;
	branchId: string;
	branches: Branch[];
	selectedProjectName: string | null;
	showConversationTools: boolean;
	busy: boolean;
	exportDisabled: boolean;
	exportPreview: ExportPayload | null;
	onBranchChange: (id: string) => void;
	onDeleteBranch: () => void;
	onExport: (format: "markdown" | "json") => void;
	onClosePreview: () => void;
}
export function ConversationOptions({
	id,
	branchId,
	branches,
	selectedProjectName,
	showConversationTools,
	busy,
	exportDisabled,
	exportPreview,
	onBranchChange,
	onDeleteBranch,
	onExport,
	onClosePreview,
}: OptionsProps) {
	const menu = useRef<HTMLDetailsElement>(null);
	useEffect(() => {
		if (!showConversationTools) return;
		function closeOutside(event: PointerEvent) {
			if (
				menu.current?.open &&
				event.target instanceof Node &&
				!menu.current.contains(event.target)
			) {
				menu.current.open = false;
			}
		}
		document.addEventListener("pointerdown", closeOutside);
		return () => document.removeEventListener("pointerdown", closeOutside);
	}, [showConversationTools]);

	function dismiss() {
		if (!menu.current) return;
		menu.current.open = false;
		menu.current.querySelector("summary")?.focus();
	}

	function exportConversation(format: "markdown" | "json") {
		dismiss();
		onExport(format);
	}

	const branchIndex = branches.findIndex((branch) => branch.id === branchId);
	return (
		<>
			{(showConversationTools || selectedProjectName) && (
				<div className="conversation-header">
					{selectedProjectName && (
						<p className="grounded-banner" title={selectedProjectName}>
							Grounded in project: {selectedProjectName}
						</p>
					)}
					{showConversationTools && (
						<details
							ref={menu}
							className="chat-options"
							onKeyDown={(event) => {
								if (event.key !== "Escape" || !event.currentTarget.open) return;
								event.preventDefault();
								event.stopPropagation();
								dismiss();
							}}
							onBlur={(event) => {
								if (
									event.relatedTarget &&
									!event.currentTarget.contains(event.relatedTarget)
								) {
									event.currentTarget.open = false;
								}
							}}
						>
							<summary title="Conversation options">
								{branches.length > 1 && (
									<span>
										{branchId === id ? "Main branch" : `Branch ${branchIndex}`}
									</span>
								)}
								<span className="sr-only">Conversation options</span>
								<svg
									width="18"
									height="18"
									viewBox="0 0 18 18"
									fill="currentColor"
									aria-hidden="true"
								>
									<circle cx="3" cy="9" r="1.4" />
									<circle cx="9" cy="9" r="1.4" />
									<circle cx="15" cy="9" r="1.4" />
								</svg>
							</summary>
							<div className="conversation-tools">
								{branches.length > 1 && (
									<>
										<label htmlFor="branch-select">Branch</label>
										<Select
											id="branch-select"
											value={branchId}
											disabled={busy}
											onChange={(event) => {
												onBranchChange(event.target.value);
												dismiss();
											}}
										>
											{branches.map((branch, index) => (
												<option key={branch.id} value={branch.id}>
													{branch.isRoot
														? "Main branch"
														: `Branch ${index} (from #${branch.ancestorOrdinal ?? "?"})`}
												</option>
											))}
										</Select>
										{branchId !== id && (
											<Button
												variant="destructive"
												disabled={busy}
												onClick={onDeleteBranch}
											>
												Delete branch
											</Button>
										)}
									</>
								)}
								<Button
									variant="quiet"
									disabled={exportDisabled}
									onClick={() => exportConversation("markdown")}
								>
									Export Markdown
								</Button>
								<Button
									variant="quiet"
									disabled={exportDisabled}
									onClick={() => exportConversation("json")}
								>
									Export JSON
								</Button>
							</div>
						</details>
					)}
				</div>
			)}
			{exportPreview && (
				<section
					className="export-preview-drawer"
					aria-label="Plaintext export preview"
				>
					<p role="alert">{exportPreview.warning}</p>
					<textarea
						aria-label="Plaintext export content"
						readOnly
						rows={6}
						value={exportPreview.content}
					/>
					<Button onClick={onClosePreview}>Close export</Button>
				</section>
			)}
		</>
	);
}

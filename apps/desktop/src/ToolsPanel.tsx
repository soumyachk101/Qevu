/**
 * [INPUT]: Tool inventory, selected-file grants, and user-confirmed tool proposals via IPC.
 * [OUTPUT]: File permission inventory, scoped tool forms, action approval and results.
 * [POS]: Desktop UI for LUM-11; previews exact scope and action before Rust executes a tool.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
	type ProposedToolCall,
	type SelectedFileInfo,
	type ToolPreview,
	type ToolResult,
	type ToolSpec,
	executeToolCall,
	listSelectedToolFiles,
	listTools,
	previewToolCall,
	revokeToolFile,
	selectToolFile,
} from "./lib/ipc/tools";

import { SettingsNotice } from "./SettingsNotice";

type ToolName = "calculator" | "current_datetime" | "read_selected_file";

export function ToolsPanel() {
	const [inventoryReady, setInventoryReady] = useState(false);
	const [specs, setSpecs] = useState<ToolSpec[]>([]);
	const [files, setFiles] = useState<SelectedFileInfo[]>([]);
	const [selectedTool, setSelectedTool] = useState<ToolName>("calculator");
	const [expression, setExpression] = useState("2 + 3 * 4");
	const [timezone, setTimezone] = useState<"utc" | "local">("utc");
	const [selectedFileId, setSelectedFileId] = useState("");
	const [pending, setPending] = useState<{
		proposal: ProposedToolCall;
		preview: ToolPreview;
	} | null>(null);
	const [result, setResult] = useState<ToolResult | null>(null);
	const [status, setStatus] = useState("");
	const [error, setError] = useState("");
	const actionLock = useRef(false);
	const [working, setWorking] = useState(false);

	function beginAction() {
		if (actionLock.current) return false;
		actionLock.current = true;
		setWorking(true);
		setError("");
		setStatus("");
		return true;
	}

	function finishAction() {
		actionLock.current = false;
		setWorking(false);
	}

	const refresh = useCallback(async () => {
		try {
			const [toolSpecs, grantedFiles] = await Promise.all([
				listTools(),
				listSelectedToolFiles(),
			]);
			setInventoryReady(true);
			setSpecs(toolSpecs);
			setFiles(grantedFiles);
			setSelectedFileId((current) =>
				grantedFiles.some((f) => f.id === current)
					? current
					: (grantedFiles[0]?.id ?? ""),
			);
		} catch {
			setError("Couldn’t load local tools and file access.");
		}
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	async function pickFile() {
		if (!beginAction()) return;
		try {
			const info = await selectToolFile();
			if (info) {
				await refresh();
				setSelectedFileId(info.id);
				setStatus(`Granted read-only access to ${info.displayName}.`);
			}
		} catch {
			setError("Couldn’t select that file safely.");
		} finally {
			finishAction();
		}
	}

	async function revoke(id: string) {
		if (!beginAction()) return;
		try {
			await revokeToolFile(id);
			await refresh();
			setStatus("Revoked file access.");
		} catch {
			setError("Couldn’t revoke file access.");
		} finally {
			finishAction();
		}
	}

	function buildProposal(): ProposedToolCall {
		switch (selectedTool) {
			case "calculator":
				return { name: "calculator", arguments: { expression } };
			case "current_datetime":
				return { name: "current_datetime", arguments: { timezone } };
			case "read_selected_file":
				return {
					name: "read_selected_file",
					arguments: { path: selectedFileId },
				};
		}
	}

	async function prepareProposal() {
		if (pending || !beginAction()) return;
		setResult(null);
		const proposal = buildProposal();
		try {
			const preview = await previewToolCall(proposal);
			setPending({ proposal, preview });
		} catch {
			setPending(null);
			setError(
				"Tool arguments were rejected. Check the inputs and review again.",
			);
		} finally {
			finishAction();
		}
	}

	async function decide(approved: boolean) {
		if (!pending || !beginAction()) return;
		const current = pending;
		setPending(null);
		try {
			const output = await executeToolCall(current.proposal, approved);
			setResult(output);
			setStatus(`Ran ${output.toolName} in ${output.elapsedMs} ms.`);
		} catch {
			setResult(null);
			if (approved) setError("Tool execution failed or was denied.");
			else setStatus("Tool denied.");
		} finally {
			finishAction();
		}
	}

	return (
		<section className="tools-panel pref-stack" aria-label="Local tools">
			<div className="tools-grants pref-group">
				<div className="pref-copy">
					<h4 id="settings-file-access-heading" tabIndex={-1}>
						File access
					</h4>
					<p>
						Select individual files to grant read-only access. You can revoke a
						grant here.
					</p>
				</div>
				{inventoryReady && files.length === 0 && (
					<p className="pref-empty">No files have been granted access.</p>
				)}
				<button
					type="button"
					disabled={working || Boolean(pending)}
					onClick={pickFile}
				>
					Select read-only file
				</button>
				{files.length > 0 && (
					<ul>
						{files.map((file) => (
							<li key={file.id}>
								<span>
									{file.displayName} ({file.byteLen} bytes)
								</span>{" "}
								<button
									type="button"
									disabled={working || Boolean(pending)}
									onClick={() => revoke(file.id)}
								>
									Revoke
								</button>
							</li>
						))}
					</ul>
				)}
			</div>

			<div className="tools-runner pref-group pref-form">
				<div className="pref-copy">
					<h4 id="settings-run-tool-heading" tabIndex={-1}>
						Run a local tool
					</h4>
					<p>
						Set the inputs, then review the exact action before approving it.
					</p>
				</div>
				<label>
					Tool{" "}
					<select
						disabled={working || Boolean(pending)}
						value={selectedTool}
						onChange={(event) =>
							setSelectedTool(event.target.value as ToolName)
						}
					>
						<option value="calculator">Calculator</option>
						<option value="current_datetime">Date and time</option>
						<option value="read_selected_file">Read selected file</option>
					</select>
				</label>

				{selectedTool === "calculator" && (
					<label>
						Expression{" "}
						<input
							type="text"
							disabled={working || Boolean(pending)}
							value={expression}
							onChange={(event) => setExpression(event.target.value)}
						/>
					</label>
				)}

				{selectedTool === "current_datetime" && (
					<label>
						Timezone{" "}
						<select
							disabled={working || Boolean(pending)}
							value={timezone}
							onChange={(event) =>
								setTimezone(event.target.value as "utc" | "local")
							}
						>
							<option value="utc">UTC</option>
							<option value="local">Local</option>
						</select>
					</label>
				)}

				{selectedTool === "read_selected_file" && (
					<label>
						Selected file{" "}
						<select
							disabled={working || Boolean(pending)}
							value={selectedFileId}
							onChange={(event) => setSelectedFileId(event.target.value)}
						>
							<option value="">Choose a granted file</option>
							{files.map((file) => (
								<option key={file.id} value={file.id}>
									{file.displayName}
								</option>
							))}
						</select>
					</label>
				)}

				<button
					type="button"
					disabled={
						working ||
						Boolean(pending) ||
						(selectedTool === "calculator" && !expression.trim()) ||
						(selectedTool === "read_selected_file" && !selectedFileId)
					}
					onClick={prepareProposal}
				>
					Review tool action
				</button>
			</div>

			{pending && (
				<section
					className="tools-approval pref-result"
					aria-label="Tool approval"
				>
					<h4>Review this action</h4>
					<p>
						<strong>{pending.preview.toolName}</strong> (
						{pending.preview.permissionClass})
					</p>
					<p>Scope: {pending.preview.scope}</p>
					<p>Action: {pending.preview.action}</p>
					<div className="tools-approval-actions">
						<button
							type="button"
							className="btn-primary"
							disabled={working}
							onClick={() => decide(true)}
						>
							Approve
						</button>
						<button
							type="button"
							disabled={working}
							onClick={() => decide(false)}
						>
							Deny
						</button>
					</div>
				</section>
			)}

			{result && <pre className="tools-result">{result.outputText}</pre>}

			{specs.length > 0 && (
				<p className="tools-specs">
					Available: {specs.map((spec) => spec.name).join(", ")} (max{" "}
					{specs[0]?.maxIterations ?? 3} iterations)
				</p>
			)}

			{working && (
				<SettingsNotice>Working on the selected action…</SettingsNotice>
			)}
			{status && <SettingsNotice>{status}</SettingsNotice>}
			{error && (
				<SettingsNotice
					kind="error"
					retry={
						!inventoryReady && !working
							? () => {
									setError("");
									void refresh();
								}
							: undefined
					}
				>
					{error}
				</SettingsNotice>
			)}
		</section>
	);
}

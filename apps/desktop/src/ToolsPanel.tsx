/**
 * [INPUT]: Tool inventory, selected-file grants, and user-confirmed tool proposals via IPC.
 * [OUTPUT]: Explicit permission approval UI and deterministic local tool runner.
 * [POS]: Desktop UI for LUM-11; previews exact scope and action before Rust executes a tool.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useState } from "react";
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

type ToolName = "calculator" | "current_datetime" | "read_selected_file";

export function ToolsPanel() {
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

	const refresh = useCallback(async () => {
		try {
			const [toolSpecs, grantedFiles] = await Promise.all([
				listTools(),
				listSelectedToolFiles(),
			]);
			setSpecs(toolSpecs);
			setFiles(grantedFiles);
			setSelectedFileId((current) =>
				grantedFiles.some((f) => f.id === current)
					? current
					: (grantedFiles[0]?.id ?? ""),
			);
		} catch {
			setStatus("Couldn't load local tools.");
		}
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	async function pickFile() {
		setStatus("");
		try {
			const info = await selectToolFile();
			if (info) {
				await refresh();
				setSelectedFileId(info.id);
				setStatus(`Granted read-only access to ${info.displayName}.`);
			}
		} catch {
			setStatus("Couldn't select that file safely.");
		}
	}

	async function revoke(id: string) {
		try {
			await revokeToolFile(id);
			await refresh();
			setStatus("Revoked file access.");
		} catch {
			setStatus("Couldn't revoke file access.");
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
		setStatus("");
		setResult(null);
		const proposal = buildProposal();
		try {
			const preview = await previewToolCall(proposal);
			setPending({ proposal, preview });
		} catch {
			setPending(null);
			setStatus("Tool arguments were rejected.");
		}
	}

	async function decide(approved: boolean) {
		if (!pending) return;
		const current = pending;
		setPending(null);
		try {
			const output = await executeToolCall(current.proposal, approved);
			setResult(output);
			setStatus(`Ran ${output.toolName} in ${output.elapsedMs} ms.`);
		} catch {
			setResult(null);
			setStatus(
				approved ? "Tool execution failed or was denied." : "Tool denied.",
			);
		}
	}

	return (
		<section className="tools-panel" aria-labelledby="tools-heading">
			<h3 id="tools-heading">Local tools</h3>
			<p className="tools-note">
				Bounded deterministic tools require explicit approval for each action.
			</p>
			<div className="tools-grants">
				<button type="button" onClick={pickFile}>
					Select read-only file
				</button>
				{files.length > 0 && (
					<ul>
						{files.map((file) => (
							<li key={file.id}>
								<span>
									{file.displayName} ({file.byteLen} bytes)
								</span>{" "}
								<button type="button" onClick={() => revoke(file.id)}>
									Revoke
								</button>
							</li>
						))}
					</ul>
				)}
			</div>

			<div className="tools-runner">
				<label>
					Tool{" "}
					<select
						value={selectedTool}
						onChange={(event) =>
							setSelectedTool(event.target.value as ToolName)
						}
					>
						<option value="calculator">calculator</option>
						<option value="current_datetime">current_datetime</option>
						<option value="read_selected_file">read_selected_file</option>
					</select>
				</label>

				{selectedTool === "calculator" && (
					<label>
						Expression{" "}
						<input
							type="text"
							value={expression}
							onChange={(event) => setExpression(event.target.value)}
						/>
					</label>
				)}

				{selectedTool === "current_datetime" && (
					<label>
						Timezone{" "}
						<select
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

				<button type="button" onClick={prepareProposal}>
					Review tool action
				</button>
			</div>

			{pending && (
				<section className="tools-approval" aria-label="Tool approval">
					<p>
						<strong>{pending.preview.toolName}</strong> (
						{pending.preview.permissionClass})
					</p>
					<p>Scope: {pending.preview.scope}</p>
					<p>Action: {pending.preview.action}</p>
					<div className="tools-approval-actions">
						<button type="button" onClick={() => decide(true)}>
							Approve
						</button>
						<button type="button" onClick={() => decide(false)}>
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

			{status && <p role="status">{status}</p>}
		</section>
	);
}

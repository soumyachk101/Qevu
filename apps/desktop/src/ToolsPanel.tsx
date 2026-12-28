/**
 * [INPUT]: Native tools IPC supplies specs, read-only file grants, scope previews and bounded results.
 * [OUTPUT]: Sculpted Calculator keypad workbench, Date & time tool, File reader and explicit permission review.
 * [POS]: Mounted in the primary Tools workspace from the main sidebar.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
	executeToolCall,
	listSelectedToolFiles,
	listTools,
	type ProposedToolCall,
	previewToolCall,
	revokeToolFile,
	type SelectedFileInfo,
	selectToolFile,
	type ToolPreview,
	type ToolResult,
	type ToolSpec,
} from "./lib/ipc/tools";
import { Button, Select, SettingsGroup, SettingsRow } from "./ui/primitives";
import "./tools-panel.css";

const labels = {
	calculator: "Calculator",
	current_datetime: "Date and time",
	read_selected_file: "Read a selected file",
};
const tabLabels = {
	calculator: "Calculator",
	current_datetime: "Date & time",
	read_selected_file: "File reader",
};
const calcPresets = ["2 + 3 * 4", "(120 * 1.18) / 12", "2^10 - 24"];
const calcKeys = [
	{ label: "C", value: "clear", kind: "fn" },
	{ label: "(", value: "(", kind: "fn" },
	{ label: ")", value: ")", kind: "fn" },
	{ label: "÷", value: " / ", kind: "op" },
	{ label: "7", value: "7", kind: "num" },
	{ label: "8", value: "8", kind: "num" },
	{ label: "9", value: "9", kind: "num" },
	{ label: "×", value: " * ", kind: "op" },
	{ label: "4", value: "4", kind: "num" },
	{ label: "5", value: "5", kind: "num" },
	{ label: "6", value: "6", kind: "num" },
	{ label: "−", value: " - ", kind: "op" },
	{ label: "1", value: "1", kind: "num" },
	{ label: "2", value: "2", kind: "num" },
	{ label: "3", value: "3", kind: "num" },
	{ label: "+", value: " + ", kind: "op" },
	{ label: "0", value: "0", kind: "num" },
	{ label: ".", value: ".", kind: "num" },
	{ label: "^", value: "^", kind: "fn" },
	{ label: "⌫", value: "back", kind: "fn" },
] as const;

type ToolName = keyof typeof labels;

function isPermissionDenied(error: unknown) {
	const message = error instanceof Error ? error.message : error;
	if (typeof message !== "string") return false;
	try {
		return JSON.parse(message)?.error === "permission_denied";
	} catch {
		return message === "permission_denied";
	}
}

function formattedValue(result: ToolResult): string | null {
	const candidate = result.output?.formatted;
	return typeof candidate === "string" && candidate.trim() ? candidate : null;
}

export function ToolsPanel() {
	const [specs, setSpecs] = useState<ToolSpec[]>([]);
	const [files, setFiles] = useState<SelectedFileInfo[]>([]);
	const [selectedTool, setSelectedTool] = useState<ToolName>("calculator");
	const [expression, setExpression] = useState("2 + 3 * 4");
	const [timezone, setTimezone] = useState("utc");
	const [selectedFileId, setSelectedFileId] = useState("");
	const [pending, setPending] = useState<{
		proposal: ProposedToolCall;
		preview: ToolPreview;
	} | null>(null);
	const [result, setResult] = useState<ToolResult | null>(null);
	const [status, setStatus] = useState("");
	const [error, setError] = useState("");
	const [fileStatus, setFileStatus] = useState("");
	const [fileError, setFileError] = useState("");
	const [operation, setOperation] = useState<
		"load" | "file" | "preview" | "approve" | "deny" | null
	>("load");
	const busy = operation !== null;
	const [loaded, setLoaded] = useState(false);
	const previewRef = useRef<HTMLFieldSetElement>(null);
	const resultRef = useRef<HTMLHeadingElement>(null);
	const reviewRef = useRef<HTMLButtonElement>(null);

	const refresh = useCallback(async () => {
		setOperation("load");
		setError("");
		try {
			const [toolSpecs, grantedFiles] = await Promise.all([
				listTools(),
				listSelectedToolFiles(),
			]);
			const supported = toolSpecs.filter((spec) =>
				Object.hasOwn(labels, spec.name),
			);
			setSpecs(supported);
			setSelectedTool((current) =>
				supported.some((spec) => spec.name === current)
					? current
					: ((supported[0]?.name as ToolName | undefined) ?? "calculator"),
			);
			setFiles(grantedFiles);
			setSelectedFileId((current) =>
				grantedFiles.some((f) => f.id === current)
					? current
					: (grantedFiles[0]?.id ?? ""),
			);
			setLoaded(true);
		} catch {
			setLoaded(false);
			setError("Couldn’t read tools and file permissions.");
		} finally {
			setOperation(null);
		}
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	useEffect(() => {
		if (pending) previewRef.current?.focus();
		else if (result) resultRef.current?.focus();
		else if (status || error) reviewRef.current?.focus();
	}, [pending, result, status, error]);

	function clearFeedback() {
		setError("");
		setStatus("");
		setResult(null);
		setFileStatus("");
		setFileError("");
	}

	function pressKey(value: string) {
		clearFeedback();
		if (value === "clear") {
			setExpression("");
			return;
		}
		if (value === "back") {
			setExpression((prev) => prev.trimEnd().slice(0, -1));
			return;
		}
		setExpression((prev) => `${prev}${value}`);
	}

	async function changeFile(id?: string) {
		if (busy || pending) return;
		setOperation("file");
		clearFeedback();
		try {
			if (id) {
				const revoked = await revokeToolFile(id);
				setFileStatus(
					revoked ? "Revoked file access." : "Access was already revoked.",
				);
			} else {
				const info = await selectToolFile();
				if (!info) return;
				setSelectedFileId(info.id);
				setFileStatus(`Granted read-only access to ${info.displayName}.`);
			}
			await refresh();
		} catch {
			setFileError(
				id ? "Couldn’t revoke file access." : "Couldn’t select that file.",
			);
		} finally {
			setOperation(null);
		}
	}

	const canReview =
		selectedTool === "calculator"
			? !!expression.trim()
			: selectedTool !== "read_selected_file" || !!selectedFileId;

	async function prepareProposal(event: React.FormEvent) {
		event.preventDefault();
		if (busy || pending || !canReview) return;
		setOperation("preview");
		clearFeedback();
		const proposal: ProposedToolCall = {
			name: selectedTool,
			arguments:
				selectedTool === "calculator"
					? { expression }
					: selectedTool === "current_datetime"
						? { timezone }
						: { path: selectedFileId },
		};
		try {
			const preview = await previewToolCall(proposal);
			setPending({ proposal, preview });
		} catch {
			setError("Couldn’t preview this action. Check the inputs and try again.");
		} finally {
			setOperation(null);
		}
	}

	async function decide(approved: boolean) {
		if (!pending || busy) return;
		setOperation(approved ? "approve" : "deny");
		try {
			const output = await executeToolCall(pending.proposal, approved);
			setResult(output);
		} catch (reason) {
			if (!approved || isPermissionDenied(reason)) setStatus("Tool denied.");
			else setError("Couldn’t run this tool. Check the inputs and try again.");
		} finally {
			setPending(null);
			setOperation(null);
		}
	}

	const locked = busy || !!pending;
	const current = specs.find((spec) => spec.name === selectedTool);
	const reviewedFile =
		pending?.preview.permissionClass === "selectedFileRead"
			? files.find((file) => file.id === pending.proposal.arguments.path)
			: undefined;
	const primaryValue = result ? formattedValue(result) : null;
	const permissionsContent = (
		<div className="tools-permissions-body">
			<div className="tools-permissions-top">
				<span className="tools-note">
					{files.length
						? "Revoking access leaves the original file untouched."
						: "Select a file to grant read-only access for this session."}
				</span>
				<Button disabled={locked} onClick={() => changeFile()}>
					Select file…
				</Button>
			</div>
			{files.length > 0 && (
				<ul
					className="tools-file-list"
					aria-label="Files with read-only access"
				>
					{files.map((file) => (
						<li key={file.id}>
							<span>
								<bdi>{file.displayName}</bdi>{" "}
								<small>({file.byteLen.toLocaleString()} bytes)</small>
							</span>
							<Button
								variant="quiet"
								disabled={locked}
								aria-label={`Revoke access to ${file.displayName}`}
								onClick={() => changeFile(file.id)}
							>
								Revoke
							</Button>
						</li>
					))}
				</ul>
			)}
			{fileStatus && (
				<p className="tools-note" role="status">
					{fileStatus}
				</p>
			)}
			{fileError && (
				<p className="tools-error" role="alert">
					{fileError}
				</p>
			)}
		</div>
	);

	return (
		<section className="tools-workbench" aria-label="Local tools">
			{!loaded ? (
				busy ? (
					<p className="tools-note" role="status">
						Reading tools and file permissions…
					</p>
				) : (
					<div>
						<p className="tools-error" role="alert">
							{error}
						</p>
						<Button onClick={refresh}>Try again</Button>
					</div>
				)
			) : (
				<>
					{specs.length > 1 && (
						<fieldset
							className="tools-segmented"
							aria-label="Choose a local tool"
						>
							{specs.map((spec) => {
								const name = spec.name as ToolName;
								return (
									<button
										key={spec.name}
										type="button"
										className="tools-tab"
										aria-pressed={selectedTool === name}
										disabled={locked}
										onClick={() => {
											clearFeedback();
											setSelectedTool(name);
										}}
									>
										{tabLabels[name]}
									</button>
								);
							})}
						</fieldset>
					)}

					{current ? (
						<div className="tools-instrument">
							<div className="tools-instrument-head">
								<h3>{labels[selectedTool]}</h3>
								<p>{current.description}</p>
							</div>

							<form
								className="tools-form"
								onSubmit={prepareProposal}
								onChange={clearFeedback}
							>
								{selectedTool === "calculator" && (
									<>
										<div className="calc-display">
											<label htmlFor="tool-expression">Expression</label>
											<input
												id="tool-expression"
												type="text"
												spellCheck={false}
												disabled={locked}
												value={expression}
												onChange={(event) => setExpression(event.target.value)}
											/>
											{result && primaryValue && (
												<div className="calc-display-result">
													<span className="calc-display-meta" role="status">
														{result.elapsedMs} ms
													</span>
													<output
														aria-label="Formatted tool output"
														className="tools-result tools-result-value"
													>
														= {primaryValue}
													</output>
												</div>
											)}
										</div>

										<fieldset className="calc-keypad" aria-label="Keypad">
											{calcKeys.map((item) => (
												<button
													key={item.label}
													type="button"
													className={
														item.kind === "op"
															? "calc-key is-op"
															: item.kind === "fn"
																? "calc-key is-fn"
																: "calc-key"
													}
													aria-label={
														item.value === "clear"
															? "Clear"
															: item.value === "back"
																? "Backspace"
																: item.label
													}
													disabled={locked}
													onClick={() => pressKey(item.value)}
												>
													{item.label}
												</button>
											))}
										</fieldset>
									</>
								)}

								{selectedTool === "current_datetime" && (
									<div className="tools-field">
										<label htmlFor="tool-timezone">Time zone</label>
										<Select
											id="tool-timezone"
											disabled={locked}
											value={timezone}
											onChange={(event) => setTimezone(event.target.value)}
										>
											<option value="utc">UTC</option>
											<option value="local">Local</option>
										</Select>
									</div>
								)}

								{selectedTool === "read_selected_file" && (
									<div className="tools-field">
										<label htmlFor="tool-file">Selected file</label>
										<Select
											id="tool-file"
											disabled={locked || !files.length}
											value={selectedFileId}
											onChange={(event) =>
												setSelectedFileId(event.target.value)
											}
										>
											<option value="">Choose a granted file</option>
											{files.map((file) => (
												<option key={file.id} value={file.id}>
													{file.displayName}
												</option>
											))}
										</Select>
										{!files.length && (
											<p className="tools-note">
												Grant read-only access to a file below first.
											</p>
										)}
									</div>
								)}

								{!pending && (
									<div className="tools-actions">
										{selectedTool === "calculator" && (
											<fieldset className="tools-presets">
												<legend className="sr-only">Examples</legend>
												{calcPresets.map((preset) => (
													<button
														key={preset}
														type="button"
														className="tools-preset-btn"
														disabled={locked}
														onClick={() => {
															clearFeedback();
															setExpression(preset);
														}}
													>
														{preset}
													</button>
												))}
											</fieldset>
										)}
										<div className="tools-actions-right">
											<Button
												ref={reviewRef}
												variant="primary"
												type="submit"
												disabled={locked || !canReview}
											>
												{operation === "preview"
													? "Preparing preview…"
													: "Review tool action"}
											</Button>
										</div>
									</div>
								)}
							</form>

							{error && (
								<p className="tools-error" role="alert">
									{error}
								</p>
							)}
							{status && (
								<p className="tools-note" role="status">
									{status}
								</p>
							)}
						</div>
					) : (
						<p className="tools-note" role="status">
							No supported tools are available on this device.
						</p>
					)}

					{pending && (
						<fieldset
							className="tools-approval-card"
							ref={previewRef}
							tabIndex={-1}
							aria-label={reviewedFile?.displayName ?? labels[selectedTool]}
							aria-describedby="tool-action tool-scope"
						>
							<h3>Approve tool action</h3>
							{reviewedFile && <bdi>{reviewedFile.displayName}</bdi>}
							<p id="tool-action">
								<strong>Action:</strong> {pending.preview.action}
							</p>
							<p id="tool-scope">
								<strong>Scope:</strong> {pending.preview.scope}
							</p>
							{reviewedFile && (
								<p className="tools-note">
									You’ll confirm this read again in a system dialog.
								</p>
							)}
							<div className="tools-actions">
								{busy && (
									<span className="tools-note" role="status">
										{operation === "deny"
											? "Denying action…"
											: "Waiting for the tool…"}
									</span>
								)}
								<div className="tools-actions-right">
									<Button disabled={busy} onClick={() => decide(false)}>
										Deny
									</Button>
									<Button
										variant="primary"
										disabled={busy}
										onClick={() => decide(true)}
									>
										Approve
									</Button>
								</div>
							</div>
						</fieldset>
					)}

					{result && !(selectedTool === "calculator" && primaryValue) && (
						<section className="tools-result-card" aria-label="Tool output">
							<div className="tools-result-head">
								<h3 ref={resultRef} tabIndex={-1}>
									Result
								</h3>
								<span className="tools-result-elapsed" role="status">
									Completed in {result.elapsedMs} ms
								</span>
							</div>
							{primaryValue ? (
								<>
									<output
										aria-label="Formatted tool output"
										className="tools-result tools-result-value"
									>
										{primaryValue}
									</output>
									<details className="tools-raw-json">
										<summary>Raw output</summary>
										<pre>{result.outputText}</pre>
									</details>
								</>
							) : (
								<pre className="tools-result">{result.outputText}</pre>
							)}
							{result.truncated && (
								<p className="tools-note" role="note">
									The result exceeded the display limit.
								</p>
							)}
						</section>
					)}

					{selectedTool === "calculator" && result && primaryValue && (
						<details className="tools-raw-json">
							<summary>Raw output</summary>
							<pre>{result.outputText}</pre>
						</details>
					)}

					{selectedTool === "read_selected_file" ? (
						<SettingsGroup title="Session file permissions">
							<SettingsRow
								label={files.length ? "Read-only access" : "No files selected"}
								description={
									files.length
										? "Revoking access leaves the original file untouched."
										: "Select a file to grant read-only access for this session."
								}
							>
								<Button disabled={locked} onClick={() => changeFile()}>
									Select file…
								</Button>
							</SettingsRow>
							{files.length > 0 && (
								<ul
									className="tools-file-list"
									aria-label="Files with read-only access"
								>
									{files.map((file) => (
										<li key={file.id}>
											<span>
												<bdi>{file.displayName}</bdi>{" "}
												<small>({file.byteLen.toLocaleString()} bytes)</small>
											</span>
											<Button
												variant="quiet"
												disabled={locked}
												aria-label={`Revoke access to ${file.displayName}`}
												onClick={() => changeFile(file.id)}
											>
												Revoke
											</Button>
										</li>
									))}
								</ul>
							)}
						</SettingsGroup>
					) : (
						<details
							className="tools-permissions-details"
							open={files.length > 0}
						>
							<summary>
								<span>Session file permissions</span>
								<span className="tools-result-elapsed">
									{files.length
										? `${files.length} granted`
										: "No files selected"}
								</span>
							</summary>
							{permissionsContent}
						</details>
					)}
				</>
			)}
		</section>
	);
}

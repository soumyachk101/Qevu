/**
 * [INPUT]: Chat, model inventory, appearance preference and Rust metadata drive the desktop shell.
 * [OUTPUT]: App opens model setup on first launch and keeps appearance and chat accessible.
 * [POS]: Root desktop view. Setup and metadata stay available during chat recovery.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { type AppInfo, readAppInfo } from "./lib/ipc/app-info";

import { AppearanceSettings } from "./AppearanceSettings";
import { Chat } from "./Chat";
import { ModelManager, type TextModelStatus } from "./ModelManager";

type State =
	| { kind: "loading" }
	| { kind: "ready"; info: AppInfo }
	| { kind: "error" };

export function App() {
	const setup = useRef<HTMLDetailsElement>(null);
	const setupSeen = useRef(false);
	const guideSetup = useCallback((status: TextModelStatus) => {
		if (setupSeen.current || !setup.current) return;
		setupSeen.current = true;
		if (status !== "ready" && status !== "busy") setup.current.open = true;
	}, []);
	const [state, setState] = useState<State>({ kind: "loading" });

	useEffect(() => {
		if (state.kind !== "loading") return;
		let active = true;
		readAppInfo().then(
			(info) => {
				if (active) setState({ kind: "ready", info });
			},
			() => {
				if (active) setState({ kind: "error" });
			},
		);
		return () => {
			active = false;
		};
	}, [state.kind]);

	function retry() {
		setState({ kind: "loading" });
	}

	return (
		<main>
			<header className="app-heading">
				<h1>qevu</h1>
				<AppearanceSettings />
			</header>
			<Chat />
			<details
				ref={setup}
				className="model-settings"
				onToggle={() => {
					setupSeen.current = true;
				}}
			>
				<summary>Local models</summary>
				<ModelManager onTextStatus={guideSetup} />
			</details>
			<output>
				{state.kind === "loading" && "Reading desktop version…"}
				{state.kind === "ready" &&
					`${state.info.productName} ${state.info.version} · ${state.info.platform} (${state.info.arch})`}
				{state.kind === "error" && "Couldn’t read the desktop version."}
			</output>
			{state.kind === "error" && (
				<button type="button" onClick={retry}>
					Try again
				</button>
			)}
		</main>
	);
}

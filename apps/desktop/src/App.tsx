/**
 * [INPUT]: Chat, ModelManager and readAppInfo supply the desktop workflows.
 * [OUTPUT]: App opens chat and provides access to local models and package metadata.
 * [POS]: Root desktop view. Setup and metadata stay available during chat recovery.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useEffect, useState } from "react";
import { type AppInfo, readAppInfo } from "./lib/ipc/app-info";

import { Chat } from "./Chat";
import { ModelManager } from "./ModelManager";

type State =
	| { kind: "loading" }
	| { kind: "ready"; info: AppInfo }
	| { kind: "error" };

export function App() {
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
			</header>
			<Chat />
			<details className="model-settings">
				<summary>Local models</summary>
				<ModelManager />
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

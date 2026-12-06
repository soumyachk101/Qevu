/**
 * [INPUT]: readAppInfo reads native package metadata from the IPC adapter.
 * [OUTPUT]: App renders the wordmark and the desktop version or a retry action.
 * [POS]: Root desktop view. Mounts ModelManager independently of package metadata.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useEffect, useState } from "react";
import { type AppInfo, readAppInfo } from "./lib/ipc/app-info";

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
			<h1>qevu</h1>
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
			<ModelManager />
		</main>
	);
}

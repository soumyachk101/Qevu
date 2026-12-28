/**
 * [INPUT]: The root element and native desktop preferences precede the first workspace paint.
 * [OUTPUT]: Mount App with the committed appearance or a retryable preferences error.
 * [POS]: Vite entry point. Shared defaults load before feature styles.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "./styles.css";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { readPreferences } from "./lib/ipc/preferences";

const element = document.getElementById("root");
if (!element) throw new Error("Missing renderer root");
const root = createRoot(element);
void readPreferences()
	.catch(() => null)
	.then((preferences) => root.render(<App initialPreferences={preferences} />));

/**
 * [INPUT]: React DOM mounts App in the document root from index.html.
 * [OUTPUT]: Starts the desktop renderer and loads its shared theme.
 * [POS]: Vite entry point for the Tauri webview.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import "./workspace.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing renderer root");
createRoot(root).render(<App />);

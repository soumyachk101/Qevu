/**
 * [INPUT]: Chat controls collapse. An explicit sidebarFooter overrides App's SidebarFooterContext.
 * [OUTPUT]: AppShell anchors the footer below history and moves it to the toolbar on collapse.
 * [POS]: The Tauri host owns window controls. Only empty toolbar space starts a drag.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
	createContext,
	type ReactNode,
	useContext,
	useId,
	useRef,
} from "react";
import { IconButton } from "./primitives";

export const SidebarFooterContext = createContext<ReactNode>(null);

export type AppShellProps = {
	sidebar: ReactNode;
	sidebarFooter?: ReactNode;
	toolbar: ReactNode;
	children: ReactNode;
	sidebarCollapsed: boolean;
	onToggleSidebar?: () => void;
};

export function AppShell({
	sidebar,
	sidebarFooter,
	toolbar,
	children,
	sidebarCollapsed,
	onToggleSidebar,
}: AppShellProps) {
	const appFooter = useContext(SidebarFooterContext);
	const footer = sidebarFooter ?? appFooter;
	const sidebarId = useId();
	const toggle = useRef<HTMLButtonElement>(null);
	const macOS = navigator.platform.startsWith("Mac");

	return (
		<div
			className="qv-window"
			data-macos={macOS}
			data-collapsed={sidebarCollapsed}
		>
			<header className="qv-titlebar" data-tauri-drag-region>
				{onToggleSidebar && (
					<IconButton
						ref={toggle}
						label={sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
						aria-expanded={!sidebarCollapsed}
						aria-controls={sidebarId}
						onClick={onToggleSidebar}
					>
						<svg
							aria-hidden="true"
							width="18"
							height="18"
							viewBox="0 0 18 18"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.3"
						>
							<rect x="1.5" y="3" width="15" height="12" rx="2.5" />
							<path d="M7 3v12M3.8 6h1M3.8 9h1" strokeLinecap="round" />
						</svg>
						<span className="sr-only">
							{sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
						</span>
					</IconButton>
				)}
				<div className="qv-toolbar" data-tauri-drag-region>
					{toolbar}
					{sidebarCollapsed && footer}
				</div>
			</header>
			<aside
				id={sidebarId}
				className="qv-sidebar"
				hidden={sidebarCollapsed}
				onKeyDown={(event) => {
					if (
						event.key !== "Escape" ||
						event.defaultPrevented ||
						event.nativeEvent.isComposing
					)
						return;
					event.preventDefault();
					event.stopPropagation();
					toggle.current?.focus();
					onToggleSidebar?.();
				}}
			>
				{sidebar}
				{!sidebarCollapsed && footer && (
					<div className="qv-sidebar-footer">{footer}</div>
				)}
			</aside>
			<main className="qv-content">{children}</main>
		</div>
	);
}

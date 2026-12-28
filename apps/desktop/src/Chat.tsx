/**
 * [INPUT]: App supplies routes, settings, model state and the selected project.
 * [OUTPUT]: Chat shows model onboarding or a draft and history in the same shell slots.
 * [POS]: The workspace key survives first send and Settings, but changes with privacy scope or selection.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { ReactNode } from "react";
import icon from "../src-tauri/icons/icon.png";
import { ConversationSidebar } from "./chat/ConversationSidebar";
import { ChatWorkspace } from "./ChatWorkspace";
import { ConversationSearch } from "./ConversationSearch";
import type { VerifiedCitation } from "./lib/ipc/chat";
import type { SettingsSection } from "./SettingsPage";
import { AppShell } from "./ui/AppShell";
import { Button } from "./ui/primitives";
import { useConversations } from "./useConversations";
import "./chat-workspace.css";

export type ChatProps = {
	active?: boolean;
	showSidebar?: boolean;
	workspaceNav?: ReactNode;
	toolbarOverride?: ReactNode;
	navigation?: ReactNode;
	notices?: ReactNode;
	children?: ReactNode;
	modelPicker?: ReactNode;
	modelId?: string | null;
	modelChanging?: boolean;
	onRefreshModel?: () => void;
	workspaceRevision?: number;
	memoryRevision?: number;
	selectedProjectId?: string | null;
	selectedProjectName?: string | null;
	needsModelSetup?: boolean;
	availableUpdate?: string | null;
	updateBusy?: boolean;
	onUpdateAndRestart?: () => void;
	onOpenSettings?: (section?: SettingsSection) => void;
	onOpenCitation?: (citation: VerifiedCitation) => void;
};

export function Chat({
	active = true,
	showSidebar = active,
	workspaceNav,
	toolbarOverride,
	navigation,
	notices,
	children,
	modelPicker,
	modelId,
	modelChanging,
	onRefreshModel,
	workspaceRevision = 0,
	memoryRevision,
	selectedProjectId = null,
	selectedProjectName = null,
	needsModelSetup = false,
	availableUpdate,
	updateBusy,
	onUpdateAndRestart,
	onOpenSettings,
	onOpenCitation,
}: ChatProps = {}) {
	const {
		sidebar,
		conversation,
		workspaceKey,
		createForSend,
		collapsed,
		setCollapsed,
		resetScope,
		markActivity,
	} = useConversations(active, workspaceRevision);
	const setup = needsModelSetup && onOpenSettings && !conversation;
	return (
		<AppShell
			sidebarCollapsed={!showSidebar || collapsed}
			onToggleSidebar={showSidebar ? () => setCollapsed(!collapsed) : undefined}
			sidebar={
				!collapsed && (
					<ConversationSidebar
						{...sidebar}
						workspaceNav={workspaceNav}
						search={
							<ConversationSearch
								key={workspaceRevision}
								currentId={sidebar.currentId}
								temporary={sidebar.temporary}
								onSelect={sidebar.onSelect}
							/>
						}
					/>
				)
			}
			toolbar={
				<>
					{navigation}
					{toolbarOverride ??
						(active && (
							<div className="chat-heading" data-tauri-drag-region>
								<h3 className="chat-current-title" title={conversation?.title}>
									{conversation?.title || "qevu"}
								</h3>
								<div className="chat-heading-right">
									{availableUpdate && onUpdateAndRestart && (
										<Button
											className="header-update-btn"
											disabled={updateBusy}
											onClick={onUpdateAndRestart}
										>
											{updateBusy
												? "Updating…"
												: `Update & Restart · v${availableUpdate}`}
										</Button>
									)}
									{modelId === null && !needsModelSetup ? (
										<span className="qv-description" role="status">
											Checking local models…
										</span>
									) : (
										!setup && modelPicker
									)}
									<label className="temporary-toggle" title="Temporary mode">
										<input
											type="checkbox"
											checked={sidebar.temporary}
											onChange={(event) => resetScope(event.target.checked)}
										/>
										<svg
											width="16"
											height="16"
											viewBox="0 0 24 24"
											fill="none"
											stroke="currentColor"
											strokeWidth="1.8"
											aria-hidden="true"
										>
											<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
											{sidebar.temporary && <path d="m8 11 3 3 5-6" />}
										</svg>
										<span>Temporary mode</span>
									</label>
								</div>
							</div>
						))}
				</>
			}
		>
			{(active || showSidebar) && notices}
			<div
				className={active ? "workspace-chat" : "workspace-chat is-hidden"}
				aria-hidden={!active}
			>
				<section className="chat chat-workspace" aria-labelledby="chat-heading">
					<h2 id="chat-heading" className="sr-only">
						Chat
					</h2>
					{sidebar.temporary && (
						<p className="chat-temp-banner">
							Temporary conversations are kept only for this session.
						</p>
					)}
					{collapsed && sidebar.loading && !conversation && (
						<p className="chat-list-status" role="status">
							Loading conversations…
						</p>
					)}
					{collapsed && sidebar.error && (
						<div className="chat-list-status" role="alert">
							{sidebar.error}{" "}
							<Button onClick={sidebar.onReload}>Reload list</Button>
						</div>
					)}
					{setup && !sidebar.loading ? (
						<div className="chat-empty-state welcome">
							<img src={icon} width="64" height="64" alt="Qevu" />
							<h4>Choose your first model</h4>
							<p>
								Download a model or import a GGUF file to chat on this device.
							</p>
							<Button
								variant="primary"
								onClick={() => onOpenSettings("models")}
							>
								Open model library
							</Button>
						</div>
					) : (
						(conversation || (!sidebar.loading && !setup)) && (
							<ChatWorkspace
								key={`${workspaceRevision}:${sidebar.temporary}:${workspaceKey}`}
								active={active}
								temporary={sidebar.temporary}
								conversation={conversation}
								onCreate={createForSend}
								refreshTitles={() => {
									void sidebar.onReload();
									onRefreshModel?.();
								}}
								onActivity={markActivity}
								selectedProjectId={sidebar.temporary ? null : selectedProjectId}
								selectedProjectName={
									sidebar.temporary ? null : selectedProjectName
								}
								needsModelSetup={needsModelSetup}
								modelId={modelId}
								modelChanging={modelChanging}
								memoryRevision={memoryRevision}
								onOpenSettings={onOpenSettings}
								onOpenCitation={onOpenCitation}
							/>
						)
					)}
				</section>
			</div>
			{children}
		</AppShell>
	);
}

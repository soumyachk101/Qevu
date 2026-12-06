//! [INPUT]: Renderer tool proposals, user-approved confirmations, and native file selections.
//! [OUTPUT]: Tool inventory, previewed permission scopes, host-gated execution, and selected-file grants.
//! [POS]: Native host boundary for LUM-11 deterministic tools; enforces schema and grants outside the LLM/renderer.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_tools::{
    denied_error_payload, ApprovalAuthority, ExecutionBudget, PermissionClass, ProposedToolCall,
    Registry, SelectedFileInfo, SelectedFileRegistry, ToolError, ToolResult, ToolSpec,
};
use rfd::{AsyncFileDialog, AsyncMessageDialog, MessageButtons, MessageDialogResult};
use serde::Serialize;
use std::sync::Mutex;
use tauri::{State, WebviewWindow};

pub(crate) struct ToolsState {
    registry: Registry,
    files: Mutex<SelectedFileRegistry>,
}

impl Default for ToolsState {
    fn default() -> Self {
        Self {
            registry: Registry::new(),
            files: Mutex::new(SelectedFileRegistry::default()),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolPreview {
    tool_name: &'static str,
    permission_class: PermissionClass,
    scope: String,
    action: String,
    deadline_ms: u64,
    result_size_limit: usize,
}

fn format_tool_error(error: ToolError) -> String {
    serde_json::to_string(&error).unwrap_or_else(|_| error.to_string())
}

pub(crate) fn run_validated(
    state: &ToolsState,
    proposal: ProposedToolCall,
    approved: bool,
) -> Result<ToolResult, String> {
    let call = state
        .registry
        .validate_call(&proposal)
        .map_err(format_tool_error)?;
    if !approved {
        let payload = denied_error_payload(call.tool_name());
        return Err(serde_json::to_string(&payload).unwrap_or_else(|_| "permission_denied".into()));
    }
    let files = state
        .files
        .lock()
        .map_err(|_| format_tool_error(ToolError::IoFailed))?;
    let authority = ApprovalAuthority::host_approved();
    let grant = state
        .registry
        .approve(&call, Some(&files), &authority)
        .map_err(format_tool_error)?;
    let mut budget = ExecutionBudget::default_bounded();
    state
        .registry
        .execute(&call, &grant, &mut budget)
        .map_err(format_tool_error)
}

#[tauri::command]
pub(crate) fn tools_list(tools: State<'_, ToolsState>) -> Vec<ToolSpec> {
    tools.registry.specs().to_vec()
}

#[tauri::command]
pub(crate) fn tools_selected_files(
    tools: State<'_, ToolsState>,
) -> Result<Vec<SelectedFileInfo>, String> {
    Ok(tools
        .files
        .lock()
        .map_err(|_| format_tool_error(ToolError::IoFailed))?
        .list())
}

#[tauri::command]
pub(crate) async fn tools_select_file(
    window: WebviewWindow,
    tools: State<'_, ToolsState>,
) -> Result<Option<SelectedFileInfo>, String> {
    let selected = AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("Select read-only file for local tools")
        .pick_file()
        .await;
    let Some(handle) = selected else {
        return Ok(None);
    };
    let path = handle.path().to_path_buf();
    let mut files = tools
        .files
        .lock()
        .map_err(|_| format_tool_error(ToolError::IoFailed))?;
    files
        .register_host_selected(&path)
        .map(Some)
        .map_err(format_tool_error)
}

#[tauri::command]
pub(crate) fn tools_revoke_file(tools: State<'_, ToolsState>, id: String) -> Result<bool, String> {
    if id.is_empty() || id.len() > 64 {
        return Err(format_tool_error(ToolError::InvalidArguments(
            "invalid file grant id".into(),
        )));
    }
    Ok(tools
        .files
        .lock()
        .map_err(|_| format_tool_error(ToolError::IoFailed))?
        .revoke(&id))
}

#[tauri::command]
pub(crate) fn tools_preview(
    tools: State<'_, ToolsState>,
    proposal: ProposedToolCall,
) -> Result<ToolPreview, String> {
    let call = tools
        .registry
        .validate_call(&proposal)
        .map_err(format_tool_error)?;
    Ok(ToolPreview {
        tool_name: call.tool_name(),
        permission_class: call.permission_class(),
        scope: call.scope().to_owned(),
        action: call.action().to_owned(),
        deadline_ms: call.deadline().as_millis() as u64,
        result_size_limit: call.result_size_limit(),
    })
}

#[tauri::command]
pub(crate) async fn tools_execute(
    window: WebviewWindow,
    tools: State<'_, ToolsState>,
    proposal: ProposedToolCall,
    approved: bool,
) -> Result<ToolResult, String> {
    let call = tools
        .registry
        .validate_call(&proposal)
        .map_err(format_tool_error)?;
    if !approved {
        let payload = denied_error_payload(call.tool_name());
        return Err(serde_json::to_string(&payload).unwrap_or_else(|_| "permission_denied".into()));
    }
    if call.permission_class() == PermissionClass::SelectedFileRead {
        let confirm = AsyncMessageDialog::new()
            .set_parent(&window)
            .set_title("Approve read-only file tool?")
            .set_description(format!(
                "Scope: {}\nAction: {}",
                call.scope(),
                call.action()
            ))
            .set_buttons(MessageButtons::YesNo)
            .show()
            .await;
        if confirm != MessageDialogResult::Yes {
            let payload = denied_error_payload(call.tool_name());
            return Err(
                serde_json::to_string(&payload).unwrap_or_else(|_| "permission_denied".into())
            );
        }
    }
    run_validated(&tools, proposal, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn host_denial_never_executes_and_returns_typed_permission_denied() {
        let state = ToolsState::default();
        let err = run_validated(
            &state,
            ProposedToolCall {
                name: "calculator".into(),
                arguments: json!({ "expression": "2 + 2" }),
            },
            false,
        )
        .unwrap_err();
        assert!(err.contains("permission_denied"), "unexpected error: {err}");
    }

    #[test]
    fn host_approval_executes_deterministic_tools_and_rejects_unselected_files() {
        let state = ToolsState::default();
        let res = run_validated(
            &state,
            ProposedToolCall {
                name: "calculator".into(),
                arguments: json!({ "expression": "(10 + 5) * 2" }),
            },
            true,
        )
        .unwrap();
        assert_eq!(res.output["formatted"], "30");

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let ungranted = root.join("secret.txt");
        std::fs::write(&ungranted, "nope").unwrap();
        let err = run_validated(
            &state,
            ProposedToolCall {
                name: "read_selected_file".into(),
                arguments: json!({ "path": ungranted.to_str().unwrap() }),
            },
            true,
        )
        .unwrap_err();
        assert!(err.contains("permissionDenied"), "unexpected error: {err}");
    }
}

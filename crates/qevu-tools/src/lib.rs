//! [INPUT]: Tool proposals, host-issued approval tokens, selected-file grants and bounded budgets.
//! [OUTPUT]: Deterministic tool registry, strict schema validation, permission enforcement and results.
//! [POS]: Security-critical boundary separating untrusted model/renderer proposals from native execution.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

mod calculator;
mod datetime;
mod files;
mod schema;

pub use files::{SelectedFileInfo, SelectedFileRegistry};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use thiserror::Error;

pub const MAX_TOOL_ITERATIONS: u8 = 3;
pub const DEFAULT_TOOL_DEADLINE: Duration = Duration::from_secs(2);
pub const DEFAULT_TOTAL_DEADLINE: Duration = Duration::from_secs(10);
pub const DEFAULT_RESULT_SIZE_LIMIT: usize = 32 * 1024;

const MAX_TOOL_NAME_LEN: usize = 64;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionClass {
    DeterministicCompute,
    SelectedFileRead,
}

#[derive(Clone, Debug, Eq, Error, PartialEq, Serialize)]
#[serde(tag = "code", content = "message", rename_all = "camelCase")]
pub enum ToolError {
    #[error("unknown tool")]
    UnknownTool,
    #[error("invalid tool arguments: {0}")]
    InvalidArguments(String),
    #[error("permission denied")]
    PermissionDenied,
    #[error("unsafe file path")]
    UnsafePath,
    #[error("selected file not found")]
    FileNotFound,
    #[error("selected file is not readable UTF-8 text")]
    InvalidFileContent,
    #[error("calculation failed: {0}")]
    EvaluationFailed(String),
    #[error("tool result exceeds size limit")]
    ResultTooLarge,
    #[error("tool execution exceeded deadline")]
    DeadlineExceeded,
    #[error("tool iteration limit exceeded")]
    IterationLimitExceeded,
    #[error("tool I/O failed")]
    IoFailed,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSpec {
    pub name: &'static str,
    pub description: &'static str,
    pub input_schema: Value,
    pub permission_class: PermissionClass,
    pub deadline_ms: u64,
    pub result_size_limit: usize,
    pub max_iterations: u8,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProposedToolCall {
    pub name: String,
    pub arguments: Value,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ToolKind {
    Calculator,
    CurrentDatetime,
    ReadSelectedFile,
}

#[derive(Clone, Debug)]
enum ValidatedArgs {
    Calculator {
        expression: String,
    },
    CurrentDatetime {
        timezone: datetime::TimezoneMode,
    },
    ReadSelectedFile {
        path: PathBuf,
        offset_bytes: u64,
        max_bytes: usize,
    },
}

#[derive(Clone, Debug)]
pub struct ValidatedToolCall {
    kind: ToolKind,
    args: ValidatedArgs,
    permission_class: PermissionClass,
    deadline: Duration,
    result_size_limit: usize,
    scope: String,
    action: String,
}

impl ValidatedToolCall {
    pub fn tool_name(&self) -> &'static str {
        match self.kind {
            ToolKind::Calculator => "calculator",
            ToolKind::CurrentDatetime => "current_datetime",
            ToolKind::ReadSelectedFile => "read_selected_file",
        }
    }

    pub fn permission_class(&self) -> PermissionClass {
        self.permission_class
    }

    pub fn deadline(&self) -> Duration {
        self.deadline
    }

    pub fn result_size_limit(&self) -> usize {
        self.result_size_limit
    }

    pub fn scope(&self) -> &str {
        &self.scope
    }

    pub fn action(&self) -> &str {
        &self.action
    }
}

/// Host-only authority required to mint a PermissionGrant.
/// Cannot be deserialized from renderer or model payloads.
pub struct ApprovalAuthority {
    _private: (),
}

impl ApprovalAuthority {
    /// Must only be constructed by the native Rust host after explicit user consent.
    pub fn host_approved() -> Self {
        Self { _private: () }
    }
}

/// Unforgeable permission grant bound to one validated tool call (and canonical file path when reading).
/// Deliberately does not implement Deserialize.
#[derive(Debug)]
pub struct PermissionGrant {
    kind: ToolKind,
    canonical_path: Option<PathBuf>,
}

#[derive(Debug)]
pub struct ExecutionBudget {
    max_iterations: u8,
    iterations_used: u8,
    started_at: Instant,
    total_deadline: Duration,
}

impl ExecutionBudget {
    pub fn new(max_iterations: u8, total_deadline: Duration) -> Self {
        Self {
            max_iterations: max_iterations.min(MAX_TOOL_ITERATIONS),
            iterations_used: 0,
            started_at: Instant::now(),
            total_deadline,
        }
    }

    pub fn default_bounded() -> Self {
        Self::new(MAX_TOOL_ITERATIONS, DEFAULT_TOTAL_DEADLINE)
    }

    pub fn iterations_used(&self) -> u8 {
        self.iterations_used
    }

    pub fn max_iterations(&self) -> u8 {
        self.max_iterations
    }

    pub fn begin_iteration(&mut self, per_tool_deadline: Duration) -> Result<Duration, ToolError> {
        if self.iterations_used >= self.max_iterations {
            return Err(ToolError::IterationLimitExceeded);
        }
        let elapsed = self.started_at.elapsed();
        let remaining = self
            .total_deadline
            .checked_sub(elapsed)
            .filter(|d| !d.is_zero())
            .ok_or(ToolError::DeadlineExceeded)?;
        self.iterations_used += 1;
        Ok(remaining.min(per_tool_deadline))
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResult {
    pub tool_name: &'static str,
    pub output: Value,
    pub output_text: String,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

#[derive(Clone, Debug)]
pub struct Registry {
    specs: [ToolSpec; 3],
}

impl Default for Registry {
    fn default() -> Self {
        Self::new()
    }
}

impl Registry {
    pub fn new() -> Self {
        let deadline_ms = DEFAULT_TOOL_DEADLINE.as_millis() as u64;
        Self {
            specs: [
                ToolSpec {
                    name: "calculator",
                    description: "Evaluate a bounded arithmetic expression deterministically (no shell or eval).",
                    input_schema: json!({
                        "type": "object",
                        "properties": {
                            "expression": {
                                "type": "string",
                                "minLength": 1,
                                "maxLength": calculator::MAX_EXPRESSION_BYTES,
                                "description": "Arithmetic expression using +, -, *, /, %, ^, parentheses, and sqrt/abs/round/floor/ceil/min/max."
                            }
                        },
                        "required": ["expression"],
                        "additionalProperties": false
                    }),
                    permission_class: PermissionClass::DeterministicCompute,
                    deadline_ms,
                    result_size_limit: DEFAULT_RESULT_SIZE_LIMIT,
                    max_iterations: MAX_TOOL_ITERATIONS,
                },
                ToolSpec {
                    name: "current_datetime",
                    description: "Read the current system date and time in UTC or local timezone.",
                    input_schema: json!({
                        "type": "object",
                        "properties": {
                            "timezone": {
                                "type": "string",
                                "enum": ["utc", "local"],
                                "description": "Timezone format: 'utc' (default) or 'local'."
                            }
                        },
                        "required": [],
                        "additionalProperties": false
                    }),
                    permission_class: PermissionClass::DeterministicCompute,
                    deadline_ms,
                    result_size_limit: DEFAULT_RESULT_SIZE_LIMIT,
                    max_iterations: MAX_TOOL_ITERATIONS,
                },
                ToolSpec {
                    name: "read_selected_file",
                    description: "Read a bounded UTF-8 slice of a user-selected local file.",
                    input_schema: json!({
                        "type": "object",
                        "properties": {
                            "path": {
                                "type": "string",
                                "minLength": 1,
                                "maxLength": 4096,
                                "description": "Canonical path of a user-selected file."
                            },
                            "offsetBytes": {
                                "type": "integer",
                                "minimum": 0,
                                "maximum": files::MAX_FILE_OFFSET_BYTES,
                                "description": "Optional byte offset to start reading from."
                            },
                            "maxBytes": {
                                "type": "integer",
                                "minimum": 1,
                                "maximum": files::MAX_FILE_READ_BYTES,
                                "description": "Optional maximum UTF-8 bytes to read."
                            }
                        },
                        "required": ["path"],
                        "additionalProperties": false
                    }),
                    permission_class: PermissionClass::SelectedFileRead,
                    deadline_ms,
                    result_size_limit: DEFAULT_RESULT_SIZE_LIMIT,
                    max_iterations: MAX_TOOL_ITERATIONS,
                },
            ],
        }
    }

    pub fn specs(&self) -> &[ToolSpec] {
        &self.specs
    }

    pub fn spec(&self, name: &str) -> Option<&ToolSpec> {
        self.specs.iter().find(|s| s.name == name)
    }

    pub fn open_ai_tools(&self) -> Vec<Value> {
        self.specs
            .iter()
            .map(|spec| {
                json!({
                    "type": "function",
                    "function": {
                        "name": spec.name,
                        "description": spec.description,
                        "parameters": spec.input_schema,
                    }
                })
            })
            .collect()
    }

    pub fn validate_call(
        &self,
        proposal: &ProposedToolCall,
    ) -> Result<ValidatedToolCall, ToolError> {
        if proposal.name.is_empty()
            || proposal.name.len() > MAX_TOOL_NAME_LEN
            || proposal.name.contains('\0')
        {
            return Err(ToolError::UnknownTool);
        }
        let spec = self.spec(&proposal.name).ok_or(ToolError::UnknownTool)?;
        schema::validate_object(&proposal.arguments, &spec.input_schema)?;

        let (kind, args, scope, action) = match spec.name {
            "calculator" => {
                let expression = proposal.arguments["expression"]
                    .as_str()
                    .ok_or_else(|| {
                        ToolError::InvalidArguments("expression must be a string".into())
                    })?
                    .to_owned();
                (
                    ToolKind::Calculator,
                    ValidatedArgs::Calculator {
                        expression: expression.clone(),
                    },
                    "Pure arithmetic computation (no file, shell, or network access)".to_owned(),
                    format!("Evaluate expression: {expression}"),
                )
            }
            "current_datetime" => {
                let timezone = datetime::TimezoneMode::parse(
                    proposal.arguments.get("timezone").and_then(Value::as_str),
                )?;
                (
                    ToolKind::CurrentDatetime,
                    ValidatedArgs::CurrentDatetime { timezone },
                    "Read local system clock (no file, shell, or network access)".to_owned(),
                    format!("Read current {} date and time", timezone.as_str()),
                )
            }
            "read_selected_file" => {
                let raw_path = proposal.arguments["path"]
                    .as_str()
                    .ok_or_else(|| ToolError::InvalidArguments("path must be a string".into()))?;
                let offset_bytes = proposal
                    .arguments
                    .get("offsetBytes")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let max_bytes = proposal
                    .arguments
                    .get("maxBytes")
                    .and_then(Value::as_u64)
                    .map(|n| n as usize)
                    .unwrap_or(files::MAX_FILE_READ_BYTES);
                let path = PathBuf::from(raw_path);
                let leaf = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("selected file")
                    .to_owned();
                (
                    ToolKind::ReadSelectedFile,
                    ValidatedArgs::ReadSelectedFile {
                        path,
                        offset_bytes,
                        max_bytes,
                    },
                    format!("Read-only access to selected file '{leaf}' (max {max_bytes} bytes)"),
                    format!("Read selected file '{leaf}' from byte {offset_bytes}"),
                )
            }
            _ => return Err(ToolError::UnknownTool),
        };

        Ok(ValidatedToolCall {
            kind,
            args,
            permission_class: spec.permission_class,
            deadline: Duration::from_millis(spec.deadline_ms),
            result_size_limit: spec.result_size_limit,
            scope,
            action,
        })
    }

    pub fn approve(
        &self,
        call: &ValidatedToolCall,
        selected_files: Option<&SelectedFileRegistry>,
        _authority: &ApprovalAuthority,
    ) -> Result<PermissionGrant, ToolError> {
        let canonical_path = match &call.args {
            ValidatedArgs::ReadSelectedFile { path, .. } => {
                let registry = selected_files.ok_or(ToolError::PermissionDenied)?;
                let canonical = files::verify_safe_regular_file(path)?;
                if !registry.contains_canonical(&canonical) {
                    return Err(ToolError::PermissionDenied);
                }
                Some(canonical)
            }
            ValidatedArgs::Calculator { .. } | ValidatedArgs::CurrentDatetime { .. } => None,
        };
        Ok(PermissionGrant {
            kind: call.kind,
            canonical_path,
        })
    }

    pub fn execute(
        &self,
        call: &ValidatedToolCall,
        grant: &PermissionGrant,
        budget: &mut ExecutionBudget,
    ) -> Result<ToolResult, ToolError> {
        if grant.kind != call.kind {
            return Err(ToolError::PermissionDenied);
        }
        let deadline = budget.begin_iteration(call.deadline)?;
        let started = Instant::now();

        let output = match &call.args {
            ValidatedArgs::Calculator { expression } => calculator::evaluate(expression)?,
            ValidatedArgs::CurrentDatetime { timezone } => datetime::current(*timezone),
            ValidatedArgs::ReadSelectedFile {
                path,
                offset_bytes,
                max_bytes,
            } => {
                let granted = grant
                    .canonical_path
                    .as_deref()
                    .ok_or(ToolError::PermissionDenied)?;
                files::read_bounded(granted, path, *offset_bytes, *max_bytes)?
            }
        };

        if started.elapsed() > deadline {
            return Err(ToolError::DeadlineExceeded);
        }

        let output_text = serde_json::to_string(&output).map_err(|_| ToolError::IoFailed)?;
        if output_text.len() > call.result_size_limit {
            return Err(ToolError::ResultTooLarge);
        }
        let truncated = output
            .get("truncated")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        Ok(ToolResult {
            tool_name: call.tool_name(),
            output,
            output_text,
            truncated,
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
    }
}

/// Format a deterministic tool denial message safe for model/UI display.
pub fn denied_error_payload(tool_name: &str) -> Value {
    json!({
        "error": "permission_denied",
        "toolName": tool_name,
        "message": "User denied permission to run this tool."
    })
}

/// Check that a path is a safe regular file without registering it.
pub fn verify_safe_selected_file(path: &Path) -> Result<PathBuf, ToolError> {
    files::verify_safe_regular_file(path)
}

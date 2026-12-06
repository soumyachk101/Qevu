//! [INPUT]: Untrusted JSON arguments and a tool's declarative JSON Schema object.
//! [OUTPUT]: Unit result confirming strict schema conformance, bounds and NUL absence.
//! [POS]: Rejects malformed arguments, extra fields and prompt-injection keys before execution.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::ToolError;
use serde_json::{Map, Value};

const MAX_OBJECT_KEYS: usize = 16;

pub(crate) fn validate_object(args: &Value, schema: &Value) -> Result<(), ToolError> {
    let args_obj = args
        .as_object()
        .ok_or_else(|| ToolError::InvalidArguments("Arguments must be a JSON object".into()))?;
    if args_obj.len() > MAX_OBJECT_KEYS {
        return Err(ToolError::InvalidArguments(
            "Too many argument fields".into(),
        ));
    }

    let properties = schema["properties"]
        .as_object()
        .ok_or_else(|| ToolError::InvalidArguments("Invalid tool schema".into()))?;
    let forbid_extra = schema["additionalProperties"].as_bool() == Some(false);

    if forbid_extra {
        for key in args_obj.keys() {
            if !properties.contains_key(key) {
                return Err(ToolError::InvalidArguments(format!(
                    "Unexpected argument '{key}'"
                )));
            }
        }
    }

    if let Some(required) = schema["required"].as_array() {
        for item in required {
            if let Some(name) = item.as_str() {
                if !args_obj.contains_key(name) {
                    return Err(ToolError::InvalidArguments(format!(
                        "Missing required argument '{name}'"
                    )));
                }
            }
        }
    }

    for (key, prop_schema) in properties {
        if let Some(value) = args_obj.get(key) {
            let prop_map = prop_schema
                .as_object()
                .ok_or_else(|| ToolError::InvalidArguments("Invalid property schema".into()))?;
            validate_value(key, value, prop_map)?;
        }
    }

    Ok(())
}

fn validate_value(
    name: &str,
    value: &Value,
    schema: &Map<String, Value>,
) -> Result<(), ToolError> {
    let expected = schema
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::InvalidArguments("Missing property type in schema".into()))?;

    match expected {
        "string" => {
            let text = value.as_str().ok_or_else(|| {
                ToolError::InvalidArguments(format!("Argument '{name}' must be a string"))
            })?;
            if text.contains('\0') {
                return Err(ToolError::InvalidArguments(format!(
                    "Argument '{name}' contains invalid NUL byte"
                )));
            }
            if let Some(min) = schema.get("minLength").and_then(Value::as_u64) {
                if (text.len() as u64) < min {
                    return Err(ToolError::InvalidArguments(format!(
                        "Argument '{name}' is shorter than minimum length {min}"
                    )));
                }
            }
            if let Some(max) = schema.get("maxLength").and_then(Value::as_u64) {
                if (text.len() as u64) > max {
                    return Err(ToolError::InvalidArguments(format!(
                        "Argument '{name}' exceeds maximum length {max}"
                    )));
                }
            }
            if let Some(allowed) = schema.get("enum").and_then(Value::as_array) {
                if !allowed.iter().any(|entry| entry.as_str() == Some(text)) {
                    return Err(ToolError::InvalidArguments(format!(
                        "Argument '{name}' is not an allowed value"
                    )));
                }
            }
            Ok(())
        }
        "integer" => {
            let num = value.as_i64().ok_or_else(|| {
                ToolError::InvalidArguments(format!("Argument '{name}' must be an integer"))
            })?;
            if let Some(min) = schema.get("minimum").and_then(Value::as_i64) {
                if num < min {
                    return Err(ToolError::InvalidArguments(format!(
                        "Argument '{name}' must be >= {min}"
                    )));
                }
            }
            if let Some(max) = schema.get("maximum").and_then(Value::as_i64) {
                if num > max {
                    return Err(ToolError::InvalidArguments(format!(
                        "Argument '{name}' must be <= {max}"
                    )));
                }
            }
            Ok(())
        }
        _ => Err(ToolError::InvalidArguments(format!(
            "Unsupported schema type '{expected}'"
        ))),
    }
}

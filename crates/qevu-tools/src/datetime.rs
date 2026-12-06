//! [INPUT]: Optional timezone selector ("utc" or "local").
//! [OUTPUT]: Current deterministic UTC or local date and time fields.
//! [POS]: Read-only clock handler with fixed-size JSON output.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::ToolError;
use chrono::{DateTime, FixedOffset, Local, Utc};
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum TimezoneMode {
    Utc,
    Local,
}

impl TimezoneMode {
    pub(crate) fn parse(raw: Option<&str>) -> Result<Self, ToolError> {
        match raw.unwrap_or("utc") {
            "utc" => Ok(Self::Utc),
            "local" => Ok(Self::Local),
            _ => Err(ToolError::InvalidArguments(
                "timezone must be 'utc' or 'local'".into(),
            )),
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Utc => "utc",
            Self::Local => "local",
        }
    }
}

pub(crate) fn format_timestamp(mode: TimezoneMode, utc_now: DateTime<Utc>) -> Value {
    let fixed: DateTime<FixedOffset> = match mode {
        TimezoneMode::Utc => utc_now.fixed_offset(),
        TimezoneMode::Local => utc_now.with_timezone(&Local).fixed_offset(),
    };
    json!({
        "timezone": mode.as_str(),
        "iso8601": fixed.to_rfc3339(),
        "date": fixed.format("%Y-%m-%d").to_string(),
        "time": fixed.format("%H:%M:%S").to_string(),
        "weekday": fixed.format("%A").to_string(),
        "offset": fixed.format("%:z").to_string(),
        "unixSeconds": fixed.timestamp(),
    })
}

pub(crate) fn current(mode: TimezoneMode) -> Value {
    format_timestamp(mode, Utc::now())
}

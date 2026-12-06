//! [INPUT]: Explicit user-triggered URL/search requests and native confirmation dialogs.
//! [OUTPUT]: User-consented SSRF-safe web excerpts and cited search links with retrieval timestamps.
//! [POS]: Never connects or resolves DNS until AsyncMessageDialog confirms the exact destination.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_web::{
    build_search_url, destination_summary, fetch_document, search_with_consent,
    validate_url_syntax, SearchCitation, WebConsentGrant, WebDocument,
};
use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult};
use tauri::WebviewWindow;

async fn request_consent(window: &WebviewWindow, title: &str, description: String) -> bool {
    let answer = AsyncMessageDialog::new()
        .set_parent(window)
        .set_title(title)
        .set_description(description)
        .set_buttons(MessageButtons::YesNo)
        .show()
        .await;
    answer == MessageDialogResult::Yes
}

#[tauri::command]
pub(crate) async fn web_fetch_url(
    window: WebviewWindow,
    url: String,
) -> Result<WebDocument, String> {
    let parsed = validate_url_syntax(&url).map_err(|e| e.to_string())?;
    let dest = destination_summary(&parsed);
    let allowed = request_consent(
        &window,
        "Allow web page fetch?",
        format!(
            "Connect to {dest} to retrieve this single URL?\n{}\n\nNo cookies, credentials, or chat history are sent.",
            parsed.as_str()
        ),
    )
    .await;
    let grant = if allowed {
        Some(WebConsentGrant::host_approved(&parsed).map_err(|e| e.to_string())?)
    } else {
        None
    };
    fetch_document(grant, parsed.as_str())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn web_search(
    window: WebviewWindow,
    query: String,
    provider_url: Option<String>,
) -> Result<Vec<SearchCitation>, String> {
    let provider = provider_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target = build_search_url(&query, provider).map_err(|e| e.to_string())?;
    let dest = destination_summary(&target);
    let allowed = request_consent(
        &window,
        "Allow web search?",
        format!(
            "Send only this search query to {dest}?\n\"{}\"\n\nNo local files or conversation history are sent.",
            query.trim()
        ),
    )
    .await;
    let grant = if allowed {
        Some(WebConsentGrant::host_approved(&target).map_err(|e| e.to_string())?)
    } else {
        None
    };
    search_with_consent(grant, &query, provider)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unapproved_grant_rejects_before_network() {
        let res = fetch_document(None, "https://example.com").await;
        assert!(res.is_err());
        let search_res = search_with_consent(None, "qevu", None).await;
        assert!(search_res.is_err());
    }
}

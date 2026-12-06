//! [INPUT]: Scoped conversation, user text, native runtime and a per-request channel.
//! [OUTPUT]: Streams ordered, committed chat events and accepts run-specific cancellation.
//! [POS]: Joins storage, token budgeting and inference inside the native host.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::{
    chat_run::{ChatEvent, Coordinator, RunError, SharedStore},
    conversations::Conversations,
    models::Models,
    runtime::{self, ManagedRuntime},
};
use qevu_inference::{ChatRequest, Message, Role, Runtime, Status};
use qevu_storage::Uuid;
use tauri::{ipc::Channel, AppHandle, Manager};

#[tauri::command]
pub(crate) async fn chat_send(
    app: AppHandle,
    temporary: bool,
    conversation_id: String,
    text: String,
    events: Channel<ChatEvent>,
) -> Result<(), String> {
    if text.trim().is_empty() || text.contains('\0') {
        return Err("Invalid input".into());
    }
    if text.len() > 65536 {
        return Err("Context limit".into());
    }
    let conversation = Uuid::parse_str(&conversation_id).map_err(|_| "Invalid conversation")?;
    let state = app.state::<ManagedRuntime>();
    let mut current = state.try_lock().map_err(|_| "Runtime busy")?;
    let store = app.state::<Conversations>().selected(temporary).clone();
    if current
        .as_mut()
        .is_none_or(|s| matches!(s.runtime.status(), Status::Stopped | Status::Failed(_)))
    {
        drop(current.take());
        *current =
            Some(runtime::load(app.clone(), app.state::<Models>().manager.clone(), None).await?);
    }
    let runtime = &mut current.as_mut().ok_or("Model unavailable")?.runtime;
    let task = start_turn(
        runtime,
        &app.state::<Coordinator>(),
        store,
        conversation,
        text,
        move |event| events.send(event).map_err(|_| ()),
    )
    .await?;
    drop(current);
    task.await
        .map_err(|_| "Generation worker stopped")?
        .map_err(|e| format!("{e:?}"))
}

async fn start_turn(
    runtime: &mut Runtime,
    coordinator: &Coordinator,
    store: SharedStore,
    conversation: Uuid,
    text: String,
    sink: impl FnMut(ChatEvent) -> Result<(), ()> + Send + 'static,
) -> Result<tauri::async_runtime::JoinHandle<Result<(), RunError>>, String> {
    let recent = store
        .lock()
        .map_err(|_| "Storage")?
        .recent_turns(conversation, 31)
        .map_err(|e| e.to_string())?;
    let mut messages = Vec::new();
    for (user, assistant) in recent.pairs {
        messages.push(Message {
            role: Role::User,
            content: user,
        });
        messages.push(Message {
            role: Role::Assistant,
            content: assistant,
        });
    }
    messages.push(Message {
        role: Role::User,
        content: text.clone(),
    });
    let (request, mut budget) = runtime
        .prepare_turn(ChatRequest {
            messages,
            max_tokens: 512,
        })
        .await
        .map_err(|e| e.to_string())?;
    budget.omitted_turns = budget
        .omitted_turns
        .saturating_add(u32::try_from(recent.omitted).unwrap_or(u32::MAX));
    let generation = runtime.generate(request).map_err(|e| e.to_string())?;
    coordinator
        .start(
            generation,
            store,
            budget,
            |db| db.start_run(conversation, &text, "gemma-4-E2B-it"),
            sink,
        )
        .map_err(|e| format!("{e:?}"))
}

#[tauri::command]
pub(crate) async fn chat_stop(app: AppHandle, run_id: String) -> Result<(), String> {
    let id = Uuid::parse_str(&run_id).map_err(|_| "Invalid run")?;
    let state = app.state::<ManagedRuntime>();
    let mut current = state.lock().await;
    let session = current.as_mut().ok_or("Stale run")?;
    app.state::<Coordinator>()
        .stop(id, &mut session.runtime)
        .await
        .map_err(|e| format!("{e:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use qevu_inference::{Backend, Profile, Resources};
    use qevu_storage::{RunState, Store};
    use serde::Deserialize;
    use std::{
        fs::File,
        path::PathBuf,
        sync::{Arc, Mutex},
    };

    #[derive(Deserialize)]
    struct Inputs {
        server: PathBuf,
        model: PathBuf,
    }

    #[tokio::test]
    #[ignore = "requires the verified real model and the prepared native resource directory"]
    async fn real_stored_chat() {
        let inputs: Inputs = serde_json::from_reader(
            File::open(std::env::var("QEVU_INFERENCE_INPUTS").unwrap()).unwrap(),
        )
        .unwrap();
        let mut runtime =
            Runtime::new(Resources::new(inputs.server.parent().unwrap(), &inputs.model).unwrap());
        runtime
            .start(Profile::Text4096(Backend::Cpu))
            .await
            .unwrap();
        let root = tempfile::tempdir().unwrap();
        let stores =
            Conversations::new(Store::open(&root.path().join("test.sqlite3")).unwrap()).unwrap();
        let store = stores.selected(false).clone();
        let id = store
            .lock()
            .unwrap()
            .create_conversation("Fixture")
            .unwrap();
        let coordinator = Coordinator::default();
        for prompt in [
            "Remember the word JUNIPER. Repeat it.",
            "What word did I ask you to remember?",
        ] {
            let events = Arc::new(Mutex::new(Vec::new()));
            let out = events.clone();
            start_turn(
                &mut runtime,
                &coordinator,
                store.clone(),
                id,
                prompt.into(),
                move |e| {
                    out.lock().unwrap().push(serde_json::to_value(e).unwrap());
                    Ok(())
                },
            )
            .await
            .unwrap()
            .await
            .unwrap()
            .unwrap();
            let events = events.lock().unwrap();
            assert_eq!(events[0]["kind"], "started");
            assert_eq!(events[1]["contextTokens"], 4096);
            assert!(events.iter().any(|e| e["kind"] == "delta"));
            assert_eq!(events.last().unwrap()["outcome"], "completed");
            for (index, e) in events.iter().enumerate() {
                assert_eq!(e["sequence"], index + 1);
            }
        }
        let rows = store.lock().unwrap().history(id, 0, 8).unwrap();
        assert_eq!(rows.len(), 4);
        assert!(rows[3].content.to_uppercase().contains("JUNIPER"));
        assert_eq!(rows[3].run.unwrap().1, RunState::Completed);
        assert!(stores
            .selected(true)
            .lock()
            .unwrap()
            .require_conversation(id)
            .is_err());
        runtime.stop().unwrap();
    }
}

//! [INPUT]: Scoped conversation, user text, native runtime and a per-request channel.
//! [OUTPUT]: Streams ordered, committed chat events and accepts run-specific cancellation.
//! [POS]: Joins storage, token budgeting and inference inside the native host, keeping the managed model resident through terminal delivery.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::{
    chat_run::{ChatEvent, Coordinator, RunError, SharedStore},
    conversations::Conversations,
    memory,
    models::Models,
    runtime::{self, ManagedRuntime},
};
use qevu_inference::{ChatRequest, Runtime, Status};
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
    let session = current.as_mut().ok_or("Model unavailable")?;
    session.begin_inference().map_err(str::to_owned)?;
    let session_id = session.id();
    let task = match start_turn(
        &mut session.runtime,
        &app.state::<Coordinator>(),
        store,
        temporary,
        conversation,
        text,
        move |event| events.send(event).map_err(|_| ()),
    )
    .await
    {
        Ok(task) => task,
        Err(error) => {
            session.finish_inference();
            return Err(error);
        }
    };
    drop(current);
    let app_for_completion = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = match task.await {
            Ok(result) => result.map_err(|e| format!("{e:?}")),
            Err(_) => Err("Generation worker stopped".to_owned()),
        };
        runtime::finish_generation(&app_for_completion, session_id).await;
        result
    })
    .await
    .map_err(|_| "Generation worker stopped")?
}

async fn start_turn(
    runtime: &mut Runtime,
    coordinator: &Coordinator,
    store: SharedStore,
    temporary: bool,
    conversation: Uuid,
    text: String,
    sink: impl FnMut(ChatEvent) -> Result<(), ()> + Send + 'static,
) -> Result<tauri::async_runtime::JoinHandle<Result<(), RunError>>, String> {
    let ctx = {
        let db = store.lock().map_err(|_| "Storage")?;
        memory::prepare_chat_context(&db, temporary, conversation, &text)?
    };
    let (mut request, mut budget) = runtime
        .prepare_turn(ChatRequest {
            messages: ctx.build_messages(&text, None),
            max_tokens: 512,
        })
        .await
        .map_err(|e| e.to_string())?;

    let total_omitted = ctx
        .older_count
        .saturating_add(budget.omitted_turns as usize);
    if total_omitted > 0 {
        let omitted_pairs = ctx.compaction_pairs(total_omitted);
        if let Some(last_omitted) = omitted_pairs.last() {
            let summary_fresh = ctx.memory_enabled
                && !temporary
                && ctx
                    .stored_summary
                    .as_ref()
                    .is_some_and(|s| s.last_ordinal >= last_omitted.assistant_ordinal);
            if !summary_fresh {
                let cutoff = ctx
                    .all_turns
                    .get(total_omitted)
                    .map_or(ctx.next_ordinal, |t| t.user_ordinal);
                let (_cancel_tx, cancel_rx) = tokio::sync::oneshot::channel();
                if let Ok(compaction) = runtime
                    .compact_turns(omitted_pairs, cutoff, cancel_rx)
                    .await
                {
                    let clean_summary = qevu_storage::strip_hidden_reasoning(&compaction.text);
                    if !clean_summary.is_empty() {
                        if ctx.memory_enabled && !temporary {
                            if let (Some(&first), Some(&last)) = (
                                compaction.source_ordinals.first(),
                                compaction.source_ordinals.last(),
                            ) {
                                if let Ok(mut db) = store.lock() {
                                    let _ =
                                        db.summary_save(conversation, first, last, &clean_summary);
                                }
                            }
                        }
                        if let Ok((next_request, next_budget)) = runtime
                            .prepare_turn(ChatRequest {
                                messages: ctx.build_messages(&text, Some(&clean_summary)),
                                max_tokens: 512,
                            })
                            .await
                        {
                            request = next_request;
                            budget = next_budget;
                        }
                    }
                }
            }
        }
    }

    budget.omitted_turns = u32::try_from(
        ctx.older_count
            .saturating_add(budget.omitted_turns as usize),
    )
    .unwrap_or(u32::MAX);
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
    let result = app
        .state::<Coordinator>()
        .stop(id, &mut session.runtime)
        .await;
    if result.is_ok() {
        session.touch();
    }
    result.map_err(|e| format!("{e:?}"))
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
                false,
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

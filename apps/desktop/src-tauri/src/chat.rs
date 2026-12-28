//! [INPUT]: Scoped conversation, user text, selected model runtime and a per-request channel.
//! [OUTPUT]: Streams ordered, committed chat events and accepts run-specific cancellation.
//! [POS]: Joins storage, token budgeting and inference inside the native host, keeping the managed model resident through terminal delivery.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::{
    chat_run::{ChatEvent, Coordinator, RetrievalAttachment, RunError, SharedStore},
    conversations::Conversations,
    media::StagedImages,
    memory,
    models::Models,
    projects::Projects,
    runtime::{self, ManagedRuntime},
};
use qevu_inference::{ChatRequest, Message, PreparedImage, Role, Runtime, Status};
use qevu_retrieval::{build_grounded_context, EvidenceStatus, RetrievalConfig};
use qevu_storage::Uuid;
use tauri::{ipc::Channel, AppHandle, Manager};

#[expect(
    clippy::too_many_arguments,
    reason = "Tauri command parameters map flat IPC arguments"
)]
#[tauri::command]
pub(crate) async fn chat_send(
    app: AppHandle,
    temporary: bool,
    conversation_id: String,
    text: String,
    branch_id: Option<String>,
    image_ids: Option<Vec<String>>,
    events: Channel<ChatEvent>,
    project_id: Option<String>,
) -> Result<(), String> {
    if text.trim().is_empty() || text.contains('\0') {
        return Err("Invalid input".into());
    }
    if text.len() > 65536 {
        return Err("Context limit".into());
    }
    let conversation = Uuid::parse_str(&conversation_id).map_err(|_| "Invalid conversation")?;
    let retrieval = match project_id.filter(|_| !temporary) {
        Some(raw) if !raw.trim().is_empty() => {
            let pid = Uuid::parse_str(raw.trim()).map_err(|_| "Invalid project")?;
            let durable = app.state::<Conversations>().selected(false).clone();
            let index = app.state::<Projects>().index.clone();
            let query = text.clone();
            let res = tauri::async_runtime::spawn_blocking(move || {
                let db = durable.lock().map_err(|_| "Storage".to_owned())?;
                index
                    .search(&db, pid, &query, RetrievalConfig::default())
                    .map_err(|e| e.to_string())
            })
            .await
            .map_err(|_| "Retrieval worker stopped".to_owned())??;
            let ctx = build_grounded_context(&text, &res, 1200);
            Some((
                ctx.system_prompt,
                RetrievalAttachment {
                    project_id: pid,
                    index: app.state::<Projects>().index.clone(),
                    retrieved: res.chunks,
                    abstained: res.status == EvidenceStatus::Insufficient,
                },
            ))
        }
        _ => None,
    };
    let branch = match branch_id {
        Some(raw) if !raw.trim().is_empty() => {
            Uuid::parse_str(&raw).map_err(|_| "Invalid branch")?
        }
        _ => conversation,
    };
    let image_ids = image_ids.unwrap_or_default();
    let state = app.state::<ManagedRuntime>();
    let mut current = state.try_lock().map_err(|_| "Runtime busy")?;
    let store = app.state::<Conversations>().selected(temporary).clone();
    let mut reload_for_vision = false;
    if !image_ids.is_empty()
        && current.as_ref().is_some_and(|s| {
            s.runtime.model_id() != app.state::<Models>().manager.manifest().model_id
        })
    {
        return Err("VisionUnsupported".into());
    }
    if !image_ids.is_empty()
        && current
            .as_ref()
            .is_some_and(|s| !s.runtime.supports_vision() && !s.has_loaded_projector())
    {
        let manager = app.state::<Models>().manager.clone();
        reload_for_vision = tauri::async_runtime::spawn_blocking(move || {
            manager
                .status(qevu_models::ArtifactId::Projector)
                .is_ok_and(|st| st == qevu_models::Status::Ready)
        })
        .await
        .map_err(|_| "Model inspection failed".to_owned())?;
    }
    if reload_for_vision {
        if let Some(mut old) = current.take() {
            old.runtime.stop().map_err(|error| error.to_string())?;
        }
        *current = Some(runtime::load(app.clone(), None).await?);
    } else if current
        .as_mut()
        .is_none_or(|s| matches!(s.runtime.status(), Status::Stopped | Status::Failed(_)))
    {
        drop(current.take());
        *current = Some(runtime::load(app.clone(), None).await?);
    }
    let session = current.as_mut().ok_or("Model unavailable")?;
    if !image_ids.is_empty() && !session.runtime.supports_vision() {
        return Err("VisionUnsupported".into());
    }
    let images = if image_ids.is_empty() {
        Vec::new()
    } else {
        app.state::<StagedImages>().take_many(&image_ids)?
    };
    session.begin_inference().map_err(str::to_owned)?;
    let session_id = session.id();
    let task = match start_turn(
        &mut session.runtime,
        &app.state::<Coordinator>(),
        store,
        TurnInput {
            temporary,
            conversation,
            branch,
            text,
            retrieval,
            images,
        },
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

struct TurnInput {
    temporary: bool,
    conversation: Uuid,
    branch: Uuid,
    text: String,
    retrieval: Option<(String, RetrievalAttachment)>,
    images: Vec<PreparedImage>,
}

async fn start_turn(
    runtime: &mut Runtime,
    coordinator: &Coordinator,
    store: SharedStore,
    input: TurnInput,
    sink: impl FnMut(ChatEvent) -> Result<(), ()> + Send + 'static,
) -> Result<tauri::async_runtime::JoinHandle<Result<(), RunError>>, String> {
    let TurnInput {
        temporary,
        conversation,
        branch,
        text,
        retrieval,
        images,
    } = input;
    let (rag_prompt, attachment) = match retrieval {
        Some((system_prompt, attachment)) => (Some(system_prompt), Some(attachment)),
        None => (None, None),
    };
    let (mut ctx, branch_recent) = {
        let db = store.lock().map_err(|_| "Storage")?;
        let ctx = memory::prepare_chat_context(&db, temporary, conversation, &text)?;
        let branch_recent = if branch != conversation {
            Some(
                db.recent_turns_on_branch(conversation, branch, 31)
                    .map_err(|e| e.to_string())?,
            )
        } else {
            None
        };
        (ctx, branch_recent)
    };
    if let Some(recent) = branch_recent {
        ctx.older_count = recent.omitted;
        ctx.recent_messages = Vec::with_capacity(recent.pairs.len() * 2);
        for (user, assistant) in recent.pairs {
            ctx.recent_messages.push(Message {
                role: Role::User,
                content: user,
            });
            ctx.recent_messages.push(Message {
                role: Role::Assistant,
                content: assistant,
            });
        }
    }
    let mut initial_messages = ctx.build_messages(&text, None);
    merge_rag_system_prompt(&mut initial_messages, rag_prompt.as_deref());
    let (mut request, mut budget) = runtime
        .prepare_turn(ChatRequest {
            messages: initial_messages,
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
                        let mut next_messages = ctx.build_messages(&text, Some(&clean_summary));
                        merge_rag_system_prompt(&mut next_messages, rag_prompt.as_deref());
                        if let Ok((next_request, next_budget)) = runtime
                            .prepare_turn(ChatRequest {
                                messages: next_messages,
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
    let generation = if images.is_empty() {
        runtime.generate(request)
    } else {
        runtime.generate_multimodal(request, images)
    }
    .map_err(|e| e.to_string())?;
    coordinator
        .start(
            generation,
            store,
            budget,
            attachment,
            |db| db.start_run_on_branch(conversation, branch, &text, runtime.model_id()),
            sink,
        )
        .map_err(|e| format!("{e:?}"))
}

fn merge_rag_system_prompt(messages: &mut Vec<Message>, rag_prompt: Option<&str>) {
    let Some(rag) = rag_prompt.filter(|s| !s.trim().is_empty()) else {
        return;
    };
    if let Some(first) = messages
        .first_mut()
        .filter(|m| matches!(m.role, Role::System))
    {
        first.content = format!("{rag}\n\n{}", first.content);
    } else {
        messages.insert(
            0,
            Message {
                role: Role::System,
                content: rag.to_owned(),
            },
        );
    }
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
        let stores = Conversations::new(
            Store::open(&root.path().join("test.sqlite3")).unwrap(),
            root.path().to_path_buf(),
        )
        .unwrap();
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
                TurnInput {
                    temporary: false,
                    conversation: id,
                    branch: id,
                    text: prompt.into(),
                    retrieval: None,
                    images: Vec::new(),
                },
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

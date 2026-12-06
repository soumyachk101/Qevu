//! [INPUT]: A prepared native Generation, a host-selected Store and an ordered event sink.
//! [OUTPUT]: Start a durable run, stream committed UTF-8 text and stop an exact run UUID.
//! [POS]: The desktop command bindings supply the runtime and select the conversation.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_inference::{
    Error as NativeError, EventKind, Generation, GenerationId, Runtime, Terminal,
};
use qevu_retrieval::{verify_citations, ProjectIndex, RetrievedChunk, VerifiedCitation};
use qevu_storage::{
    Failure, Outcome, StartedRun, Store, TokenCounts, Uuid, MAX_DELTA_BYTES, MAX_MESSAGE_BYTES,
};
use serde::Serialize;
use std::sync::{Arc, Mutex};
use tokio::time::{timeout_at, Duration, Instant};

const BATCH_BYTES: usize = 4096;
const BATCH_DELAY: Duration = Duration::from_millis(50);
const _: () = assert!(BATCH_BYTES <= MAX_DELTA_BYTES);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RunError {
    Busy,
    Stale,
    Storage,
    Delivery,
    Disconnected,
    ContextLimit,
    Runtime,
    InvalidStream,
    NotFound,
    InvalidInput,
}

impl From<qevu_storage::Error> for RunError {
    fn from(error: qevu_storage::Error) -> Self {
        use qevu_storage::Error::*;
        match error {
            ActiveRun | Busy => Self::Busy,
            NotFound => Self::NotFound,
            InvalidInput => Self::InvalidInput,
            StaleOffset | TerminalRun => Self::Stale,
            _ => Self::Storage,
        }
    }
}

use qevu_inference::TurnBudget as Budget;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatEvent {
    run_id: String,
    sequence: u32,
    #[serde(flatten)]
    body: Body,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Body {
    Started,
    Budget(Budget),
    Delta {
        text: String,
    },
    Citations {
        citations: Vec<VerifiedCitation>,
        invalid_citation_ids: Vec<String>,
        abstained: bool,
    },
    Terminal {
        outcome: EndState,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<RunError>,
        #[serde(skip_serializing_if = "Option::is_none")]
        prompt_tokens: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        completion_tokens: Option<u32>,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum EndState {
    Completed,
    Cancelled,
    Failed,
}

pub(crate) type SharedStore = Arc<Mutex<Store>>;

pub(crate) struct RetrievalAttachment {
    pub project_id: Uuid,
    pub index: Arc<ProjectIndex>,
    pub retrieved: Vec<RetrievedChunk>,
    pub abstained: bool,
}

#[derive(Clone, Default)]
pub(crate) struct Coordinator {
    active: Arc<Mutex<Option<(Uuid, GenerationId)>>>,
}

impl Coordinator {
    pub(crate) fn is_busy(&self) -> bool {
        self.active
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(true)
    }

    /// Call with the store unlocked. begin chooses the host's send or retry transaction.
    /// The sink must enqueue in order and return promptly, returning Err on backpressure.
    pub(crate) fn start(
        &self,
        mut generation: Generation,
        store: SharedStore,
        budget: Budget,
        retrieval: Option<RetrievalAttachment>,
        begin: impl FnOnce(&mut Store) -> qevu_storage::Result<StartedRun>,
        sink: impl FnMut(ChatEvent) -> Result<(), ()> + Send + 'static,
    ) -> Result<tauri::async_runtime::JoinHandle<Result<(), RunError>>, RunError> {
        let mut active = self.active.lock().map_err(|_| RunError::Runtime)?;
        if active.is_some() {
            return Err(RunError::Busy);
        }
        let started = {
            let mut db = store.lock().map_err(|_| RunError::Storage)?;
            begin(&mut db)?
        };
        let id = started.id;
        let native = generation.id();
        *active = Some((id, native));
        drop(active);

        let coordinator = self.clone();
        let task = tauri::async_runtime::spawn(async move {
            let mut run = Run::new(id, store, sink);
            run.assistant_message_id = Some(started.assistant_message_id);
            run.retrieval = retrieval;
            let result = run.consume(&mut generation, budget).await;
            // Closing the receiver also stops native production on delivery or storage failure.
            drop(generation);
            let finished = run.finish(result);
            let mut active = coordinator.active.lock().unwrap_or_else(|e| e.into_inner());
            if *active == Some((id, native)) {
                *active = None;
            }
            finished
        });
        Ok(task)
    }

    pub(crate) async fn stop(&self, id: Uuid, runtime: &mut Runtime) -> Result<(), RunError> {
        let native = {
            let active = self.active.lock().map_err(|_| RunError::Runtime)?;
            active
                .filter(|(run, _)| *run == id)
                .map(|(_, native)| native)
                .ok_or(RunError::Stale)?
        };
        runtime.cancel(native).await.map_err(|error| match error {
            NativeError::Stale => RunError::Stale,
            _ => RunError::Runtime,
        })
    }
}

struct Run<S> {
    id: Uuid,
    assistant_message_id: Option<Uuid>,
    store: SharedStore,
    sink: S,
    sequence: u32,
    offset: usize,
    pending: String,
    accumulated: String,
    retrieval: Option<RetrievalAttachment>,
    deadline: Option<Instant>,
    ended: bool,
}

impl<S: FnMut(ChatEvent) -> Result<(), ()>> Run<S> {
    fn new(id: Uuid, store: SharedStore, sink: S) -> Self {
        Self {
            id,
            assistant_message_id: None,
            store,
            sink,
            sequence: 0,
            offset: 0,
            pending: String::new(),
            accumulated: String::new(),
            retrieval: None,
            deadline: None,
            ended: false,
        }
    }

    fn emit(&mut self, body: Body) -> Result<(), RunError> {
        self.sequence += 1;
        (self.sink)(ChatEvent {
            run_id: self.id.to_string(),
            sequence: self.sequence,
            body,
        })
        .map_err(|()| RunError::Delivery)
    }

    async fn consume(
        &mut self,
        generation: &mut Generation,
        budget: Budget,
    ) -> Result<Terminal, RunError> {
        self.emit(Body::Started)?;
        self.emit(Body::Budget(budget))?;
        let mut expected = 1;
        loop {
            let event = if let Some(deadline) = self.deadline {
                if Instant::now() >= deadline {
                    self.flush()?;
                    continue;
                }
                match timeout_at(deadline, generation.next()).await {
                    Ok(event) => event,
                    Err(_) => {
                        self.flush()?;
                        continue;
                    }
                }
            } else {
                generation.next().await
            }
            .ok_or(RunError::Disconnected)?;
            if event.generation != generation.id() || event.sequence != expected {
                return Err(RunError::InvalidStream);
            }
            expected += 1;
            match event.kind {
                EventKind::Delta(text) => self.append(&text)?,
                EventKind::Terminal(end) => return Ok(end),
            }
        }
    }

    fn append(&mut self, mut text: &str) -> Result<(), RunError> {
        if self.ended {
            return Err(RunError::Stale);
        }
        if text.contains('\0') {
            return Err(RunError::InvalidStream);
        }
        while !text.is_empty() {
            let room = BATCH_BYTES - self.pending.len();
            let take = text.floor_char_boundary(room.min(text.len()));
            if take > 0 {
                if self.pending.is_empty() {
                    self.deadline = Some(Instant::now() + BATCH_DELAY);
                }
                self.pending.push_str(&text[..take]);
                text = &text[take..];
            }
            if self.pending.len() == BATCH_BYTES || !text.is_empty() {
                self.flush()?;
            }
        }
        Ok(())
    }

    fn flush(&mut self) -> Result<(), RunError> {
        self.deadline = None;
        if self.pending.is_empty() {
            return Ok(());
        }
        let text = std::mem::take(&mut self.pending);
        if self.accumulated.len().saturating_add(text.len()) <= MAX_MESSAGE_BYTES {
            self.accumulated.push_str(&text);
        }
        self.offset = self
            .store
            .lock()
            .map_err(|_| RunError::Storage)?
            .append_partial(self.id, self.offset, &text)?;
        self.emit(Body::Delta { text })
    }

    fn finish(&mut self, end: Result<Terminal, RunError>) -> Result<(), RunError> {
        if self.ended {
            return Ok(());
        }
        self.ended = true;
        let end = self.flush().and(end);
        let (outcome, mut state, mut error, mut usage) = match end {
            Ok(Terminal::Completed(done)) => (
                Outcome::Completed,
                EndState::Completed,
                None,
                Some(TokenCounts {
                    input: done.prompt_tokens,
                    output: done.completion_tokens,
                }),
            ),
            Ok(Terminal::Cancelled) => (Outcome::Cancelled, EndState::Cancelled, None, None),
            other => {
                let code = match other {
                    Err(error) => error,
                    Ok(Terminal::Failed(NativeError::Context)) => RunError::ContextLimit,
                    Ok(Terminal::Failed(NativeError::Disconnected)) => RunError::Disconnected,
                    _ => RunError::Runtime,
                };
                let failure = if code == RunError::ContextLimit {
                    Failure::ContextLimit
                } else {
                    Failure::Runtime
                };
                (Outcome::Failed(failure), EndState::Failed, Some(code), None)
            }
        };
        let mut verified_citations = None;
        let commit = self
            .store
            .lock()
            .map_err(|_| RunError::Storage)
            .and_then(|mut db| {
                db.finish_run(self.id, self.offset, "", outcome, usage)
                    .map_err(RunError::from)?;
                if let Some(attachment) = &self.retrieval {
                    let check = verify_citations(&self.accumulated, &attachment.retrieved);
                    if let Some(message_id) = self.assistant_message_id {
                        attachment
                            .index
                            .save_citations(
                                &mut db,
                                message_id,
                                attachment.project_id,
                                &attachment.retrieved,
                                &check.verified,
                            )
                            .map_err(|_| RunError::Storage)?;
                    }
                    verified_citations =
                        Some((check.verified, check.invalid_ids, attachment.abstained));
                }
                Ok(())
            });
        if let Err(reason) = commit {
            state = EndState::Failed;
            error = Some(reason);
            usage = None;
            verified_citations = None;
        }
        if let Some((citations, invalid_citation_ids, abstained)) = verified_citations {
            let _ = self.emit(Body::Citations {
                citations,
                invalid_citation_ids,
                abstained,
            });
        }
        // The durable outcome precedes notification. A lost terminal cannot rewrite it.
        self.emit(Body::Terminal {
            outcome: state,
            error,
            prompt_tokens: usage.map(|counts| counts.input),
            completion_tokens: usage.map(|counts| counts.output),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use qevu_storage::RunState;
    use serde_json::{json, Value};

    fn fixture() -> (SharedStore, Uuid, Uuid) {
        let mut db = Store::temporary().unwrap();
        let conversation = db.create_conversation("fixture").unwrap();
        let run = db.start_run(conversation, "fixture", "fixture").unwrap();
        (Arc::new(Mutex::new(db)), conversation, run.id)
    }

    #[test]
    fn cancelled_multibyte_output_survives_batch_split_and_duplicate_terminal() {
        let (store, conversation, id) = fixture();
        let mut events = Vec::new();
        let mut run = Run::new(id, store.clone(), |event| {
            events.push(serde_json::to_value(event).unwrap());
            Ok(())
        });
        let prefix = "a".repeat(BATCH_BYTES - 1);
        run.emit(Body::Started).unwrap();
        run.append(&prefix).unwrap();
        run.append("水🦀").unwrap();
        run.finish(Ok(Terminal::Cancelled)).unwrap();
        run.finish(Err(RunError::Disconnected)).unwrap();
        assert_eq!(run.append("late"), Err(RunError::Stale));
        drop(run);
        assert_eq!(events.len(), 4);
        assert_eq!(events[1]["text"], prefix);
        assert_eq!(events[2]["text"], "水🦀");
        assert_eq!(
            events[3],
            json!({
                "kind": "terminal", "runId": id.to_string(), "sequence": 4, "outcome": "cancelled"
            })
        );
        let rows = store.lock().unwrap().history(conversation, 0, 8).unwrap();
        assert_eq!(rows[1].content, format!("{prefix}水🦀"));
        assert_eq!(rows[1].run, Some((id, RunState::Cancelled)));
    }

    #[test]
    fn failed_delta_delivery_finalizes_committed_bytes_once() {
        let (store, conversation, id) = fixture();
        let mut events = Vec::<Value>::new();
        let mut run = Run::new(id, store.clone(), |event| {
            let event = serde_json::to_value(event).unwrap();
            let rejected = event["kind"] == "delta";
            events.push(event);
            if rejected {
                Err(())
            } else {
                Ok(())
            }
        });
        let result = run.append(&"x".repeat(BATCH_BYTES));
        assert_eq!(result, Err(RunError::Delivery));
        run.finish(result.map(|()| Terminal::Cancelled)).unwrap();
        run.finish(Ok(Terminal::Cancelled)).unwrap();
        drop(run);
        assert_eq!(events.len(), 2);
        assert_eq!(events[1]["error"], "delivery");
        assert_eq!(events[1]["outcome"], "failed");
        let rows = store.lock().unwrap().history(conversation, 0, 8).unwrap();
        assert_eq!(rows[1].content.len(), BATCH_BYTES);
        assert_eq!(rows[1].run, Some((id, RunState::Failed)));
    }

    #[test]
    fn retrieval_attachment_verifies_citations_and_persists_valid_sources() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let mut db = Store::open(&root.join("chat.sqlite3")).unwrap();
        let index = Arc::new(ProjectIndex::new());
        let project = index.create_project(&mut db, "Spec").unwrap();
        let docs = root.join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        std::fs::write(docs.join("spec.md"), "Line one\nPort is 8080\n").unwrap();
        index
            .import_paths(&mut db, project.id, &[docs], &[])
            .unwrap();
        let search = index
            .search(&db, project.id, "port 8080", Default::default())
            .unwrap();
        let conv = db.create_conversation("Grounded").unwrap();
        let started = db.start_run(conv, "What port?", "fixture").unwrap();
        let shared = Arc::new(Mutex::new(db));
        let mut events = Vec::<Value>::new();
        let mut run = Run::new(started.id, shared.clone(), |event| {
            events.push(serde_json::to_value(event).unwrap());
            Ok(())
        });
        run.assistant_message_id = Some(started.assistant_message_id);
        run.retrieval = Some(RetrievalAttachment {
            project_id: project.id,
            index: index.clone(),
            retrieved: search.chunks,
            abstained: false,
        });
        run.emit(Body::Started).unwrap();
        run.append("Port is 8080 [S1], not [S99].").unwrap();
        run.finish(Ok(Terminal::Completed(qevu_inference::Completion {
            reason: qevu_inference::FinishReason::Stop,
            prompt_tokens: 10,
            completion_tokens: 8,
        })))
        .unwrap();
        drop(run);
        let cite_event = events
            .iter()
            .find(|e| e["kind"] == "citations")
            .expect("citations event");
        assert_eq!(cite_event["citations"].as_array().unwrap().len(), 1);
        assert_eq!(cite_event["citations"][0]["citationId"], "S1");
        assert_eq!(cite_event["invalidCitationIds"], json!(["S99"]));
        let saved = index
            .message_citations(&shared.lock().unwrap(), started.assistant_message_id)
            .unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].display_name, "spec.md");
    }
}

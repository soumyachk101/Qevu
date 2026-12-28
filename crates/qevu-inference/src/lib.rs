//! [INPUT]: Host-selected native bundle and catalog-backed model leases or qualified Gemma inputs.
//! [OUTPUT]: Runtime lifecycle, model switches, measured turn budgets, chat generations and summaries.
//! [POS]: Private inference boundary. The desktop host owns one Runtime per application.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

mod budget;
mod compaction;
pub mod media;
mod process;
mod resources;
mod selection;
mod stream;
mod transport;

pub use budget::TurnBudget;
pub use compaction::{CompactionPair, CompactionSummary};
pub use media::PreparedImage;
pub use resources::Resources;
pub use selection::ModelState;
use serde::Serialize;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use tokio::time::timeout;
use transport::Session;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Backend {
    Cpu,
    Metal,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Profile {
    Text4096(Backend),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    Resource,
    Unsupported,
    UnsupportedModel,
    UnsupportedSystemRole,
    ModelMissing,
    ModelCorrupt,
    TemplateMismatch,
    Identity,
    Binding,
    Authentication,
    Random,
    Process,
    Exited(Option<i32>),
    Timeout,
    Transport,
    Protocol,
    Rejected,
    InvalidRequest,
    InvalidMedia,
    Limit,
    Context,
    Busy,
    Stopped,
    Stale,
    Disconnected,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedModel => f.write_str("Choose a supported model from Local models."),
            Self::UnsupportedSystemRole => f.write_str(
                "This model cannot use system messages. Disable memory and retrieval or select a model with system support.",
            ),
            Self::ModelMissing => f.write_str("Install the selected model in Local models first."),
            Self::ModelCorrupt => f.write_str("Model verification failed. Reinstall the model."),
            Self::TemplateMismatch => f.write_str(
                "The loaded chat template does not match the selected GGUF. Choose another model.",
            ),
            _ => write!(f, "{self:?}"),
        }
    }
}

impl std::error::Error for Error {}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    System,
    User,
    Assistant,
}

#[derive(Serialize)]
pub struct Message {
    pub role: Role,
    pub content: String,
}

pub struct ChatRequest {
    pub messages: Vec<Message>,
    pub max_tokens: u16,
}

const MAX_MESSAGES: usize = 64;
const MAX_CONTENT_BYTES: usize = 65_536;
const MAX_OUTPUT: u16 = 1024;

impl ChatRequest {
    fn validate(&self) -> Result<(), Error> {
        if self.messages.is_empty()
            || self.messages.len() > MAX_MESSAGES
            || !(1..=MAX_OUTPUT).contains(&self.max_tokens)
        {
            return Err(Error::InvalidRequest);
        }
        let mut total = 0;
        for message in &self.messages {
            if message.content.len() > MAX_CONTENT_BYTES - total
                || message.content.trim().is_empty()
            {
                return Err(Error::InvalidRequest);
            }
            total += message.content.len();
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct GenerationId(u64);

impl GenerationId {
    pub fn value(self) -> u64 {
        self.0
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Stopped,
    Ready(Profile),
    Generating(Profile, GenerationId),
    Failed(Error),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FinishReason {
    Stop,
    Length,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Completion {
    pub reason: FinishReason,
    pub prompt_tokens: u32,
    pub completion_tokens: u32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Terminal {
    Completed(Completion),
    Cancelled,
    Failed(Error),
}

pub enum EventKind {
    Delta(String),
    Terminal(Terminal),
}

pub struct Event {
    pub generation: GenerationId,
    pub sequence: u32,
    pub kind: EventKind,
}

#[derive(Default)]
struct Delivery {
    interrupted: Option<Terminal>,
    retired: bool,
}

pub struct Generation {
    id: GenerationId,
    sequence: u32,
    delivery: Arc<Mutex<Delivery>>,
    deltas: mpsc::Receiver<String>,
    terminal: oneshot::Receiver<Terminal>,
}

impl Generation {
    pub fn id(&self) -> GenerationId {
        self.id
    }

    /// Cancel-safe. Delivers exactly one terminal. Cancellation discards queued deltas.
    pub async fn next(&mut self) -> Option<Event> {
        let interrupted = {
            let state = self.delivery.lock().unwrap();
            if state.retired {
                return None;
            }
            state.interrupted
        };
        let kind = match interrupted {
            Some(end) => EventKind::Terminal(end),
            None => match self.deltas.recv().await {
                Some(text) => EventKind::Delta(text),
                None => EventKind::Terminal(
                    (&mut self.terminal)
                        .await
                        .unwrap_or(Terminal::Failed(Error::Disconnected)),
                ),
            },
        };
        let mut state = self.delivery.lock().unwrap();
        let kind = state.interrupted.map(EventKind::Terminal).unwrap_or(kind);
        if matches!(kind, EventKind::Terminal(_)) {
            state.retired = true;
        }
        self.sequence += 1;
        Some(Event {
            generation: self.id,
            sequence: self.sequence,
            kind,
        })
    }
}

impl Drop for Generation {
    fn drop(&mut self) {
        self.delivery.lock().unwrap().retired = true;
        self.deltas.close();
    }
}

struct Active {
    id: GenerationId,
    task: JoinHandle<()>,
    delivery: Arc<Mutex<Delivery>>,
}

impl Active {
    fn interrupt(&self, terminal: Terminal) {
        let mut state = self.delivery.lock().unwrap();
        if !state.retired && state.interrupted.is_none() {
            state.interrupted = Some(terminal);
        }
        self.task.abort();
    }
}

pub struct Runtime {
    resources: Resources,
    session: Option<Arc<Session>>,
    active: Option<Active>,
    status: Status,
    model_state: watch::Sender<ModelState>,
}

impl Runtime {
    pub fn new(resources: Resources) -> Self {
        Self {
            resources,
            session: None,
            active: None,
            status: Status::Stopped,
            model_state: watch::channel(ModelState::Stopped).0,
        }
    }

    pub fn status(&mut self) -> Status {
        if let Some(session) = &self.session {
            if let Err(error) = session.process.alive() {
                if let Some(active) = self.active.take() {
                    active.interrupt(Terminal::Failed(error));
                }
                self.session = None;
                self.status = Status::Failed(error);
                self.report_failure(self.model_id().to_owned(), error);
            }
        }
        if let Status::Generating(profile, _) = self.status {
            if let Some(active) = &self.active {
                if active.delivery.lock().unwrap().retired {
                    active.task.abort();
                    self.active = None;
                    self.status = Status::Ready(profile);
                }
            }
        }
        self.status
    }

    pub async fn health(&mut self) -> Result<(), Error> {
        if let Status::Failed(error) = self.status() {
            return Err(error);
        }
        let session = self.session.as_ref().ok_or(Error::Stopped)?;
        timeout(Duration::from_secs(5), session.health())
            .await
            .map_err(|_| Error::Timeout)?
    }

    fn ready_profile(&mut self) -> Result<Profile, Error> {
        match self.status() {
            Status::Ready(profile) => Ok(profile),
            Status::Failed(error) => Err(error),
            Status::Generating(_, _) => Err(Error::Busy),
            Status::Stopped => Err(Error::Stopped),
        }
    }

    /// Retains an optional leading system message, complete recent user/assistant
    /// pairs, and the final user message. Pass the returned request to generate.
    pub async fn prepare_turn(
        &mut self,
        request: ChatRequest,
    ) -> Result<(ChatRequest, TurnBudget), Error> {
        self.ready_profile()?;
        let session = self.session.as_ref().ok_or(Error::Stopped)?;
        timeout(Duration::from_secs(30), budget::prepare(session, request))
            .await
            .map_err(|_| Error::Timeout)?
    }

    pub fn supports_vision(&self) -> bool {
        self.session
            .as_ref()
            .is_some_and(|session| session.vision_supported)
    }

    pub fn generate(&mut self, request: ChatRequest) -> Result<Generation, Error> {
        self.generate_multimodal(request, Vec::new())
    }

    /// Never silently strips images into text: rejects non-empty images whenever vision capability is absent.
    pub fn generate_multimodal(
        &mut self,
        request: ChatRequest,
        images: Vec<PreparedImage>,
    ) -> Result<Generation, Error> {
        let profile = self.ready_profile()?;
        request.validate()?;
        self.resources.chat.check_messages(&request.messages)?;
        if !images.is_empty() && !self.supports_vision() {
            return Err(Error::Unsupported);
        }
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let id = GenerationId(
            NEXT.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
                .map_err(|_| Error::Limit)?,
        );
        let delivery = Arc::new(Mutex::new(Delivery::default()));
        let (tx, deltas) = mpsc::channel(32);
        let (end, terminal) = oneshot::channel();
        let session = self.session.clone().ok_or(Error::Stopped)?;
        let task = tokio::spawn(async move {
            let disconnected = tx.clone();
            let result = tokio::select! {
                _ = disconnected.closed() => return,
                result = timeout(Duration::from_secs(180), session.generate_with_images(request, images, tx)) => result.unwrap_or(Err(Error::Timeout)),
            };
            let result = match result {
                Ok(completion) => Terminal::Completed(completion),
                Err(error) => Terminal::Failed(session.process.alive().err().unwrap_or(error)),
            };
            let _ = end.send(result);
        });
        self.active = Some(Active {
            id,
            task,
            delivery: delivery.clone(),
        });
        self.status = Status::Generating(profile, id);
        Ok(Generation {
            id,
            sequence: 0,
            delivery,
            deltas,
            terminal,
        })
    }

    pub async fn cancel(&mut self, id: GenerationId) -> Result<(), Error> {
        let Status::Generating(profile, current) = self.status() else {
            return Err(Error::Stale);
        };
        if id != current {
            return Err(Error::Stale);
        }
        let active = self.active.as_ref().ok_or(Error::Stale)?;
        debug_assert_eq!(active.id, id);
        active.interrupt(Terminal::Cancelled);
        // Keep Active installed across await so dropping this future leaves a recoverable owner.
        if let Some(active) = self.active.as_mut() {
            let _ = (&mut active.task).await;
        }
        self.active = None;
        self.status = Status::Ready(profile);
        Ok(())
    }

    pub fn stop(&mut self) -> Result<(), Error> {
        if let Some(active) = self.active.take() {
            active.interrupt(Terminal::Cancelled);
        }
        if let Some(session) = &self.session {
            if let Err(error) = session.process.stop() {
                self.status = Status::Failed(error);
                self.report_failure(self.model_id().to_owned(), error);
                return Err(error);
            }
        }
        self.session = None;
        self.status = Status::Stopped;
        self.model_state.send_replace(ModelState::Stopped);
        Ok(())
    }

    pub async fn restart(&mut self, profile: Profile) -> Result<(), Error> {
        self.stop()?;
        self.start(profile).await
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn synthetic_generation() -> (Runtime, Generation) {
        let profile = Profile::Text4096(Backend::Cpu);
        let id = GenerationId(42);
        let delivery = Arc::new(Mutex::new(Delivery::default()));
        let (tx, deltas) = mpsc::channel(1);
        tx.try_send("queued fixture".to_owned()).unwrap();
        let (end, terminal) = oneshot::channel();
        let task = tokio::spawn(async move {
            tx.closed().await;
            drop(end);
        });
        let runtime = Runtime {
            resources: Resources::fixture(),
            model_state: watch::channel(ModelState::Stopped).0,
            session: None,
            active: Some(Active {
                id,
                delivery: delivery.clone(),
                task,
            }),
            status: Status::Generating(profile, id),
        };
        (
            runtime,
            Generation {
                id,
                sequence: 0,
                delivery,
                deltas,
                terminal,
            },
        )
    }

    #[tokio::test]
    async fn stale_cancel_leaves_active_run_and_cancel_discards_queued_text() {
        let (mut runtime, mut stream) = synthetic_generation();
        assert_eq!(runtime.switch_model("other").await, Err(Error::Busy));
        assert_eq!(runtime.cancel(GenerationId(41)).await, Err(Error::Stale));
        runtime.cancel(stream.id()).await.unwrap();
        let event = stream.next().await.unwrap();
        assert_eq!(event.generation, stream.id());
        assert_eq!(event.sequence, 1);
        assert!(matches!(
            event.kind,
            EventKind::Terminal(Terminal::Cancelled)
        ));
        assert!(stream.next().await.is_none());
        assert_eq!(runtime.cancel(stream.id()).await, Err(Error::Stale));
    }

    #[tokio::test]
    async fn host_drop_invalidates_buffered_output() {
        let (runtime, mut stream) = synthetic_generation();
        drop(runtime);
        let end = stream.next().await.unwrap();
        assert!(matches!(end.kind, EventKind::Terminal(Terminal::Cancelled)));
        assert!(stream.next().await.is_none());
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(1);
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir =
                std::env::temp_dir().join(format!("qevu-inf-{label}-{}-{n}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn resources_rejects_relative_traversal_and_symlinks() {
        let dir = TempDir::new("resources");
        let rt = dir.0.join("runtime");
        fs::create_dir(&rt).unwrap();
        let server_name = if cfg!(windows) {
            "llama-server.exe"
        } else {
            "llama-server"
        };
        let server = rt.join(server_name);
        fs::write(&server, b"stub").unwrap();
        let model = dir.0.join("model.gguf");
        let f = fs::File::create(&model).unwrap();
        f.set_len(3_349_516_256).unwrap();
        drop(f);

        assert!(Resources::new(&rt, &model).is_ok());
        assert!(matches!(
            Resources::new(Path::new("relative"), &model),
            Err(Error::Resource)
        ));
        assert!(matches!(
            Resources::new(&rt, Path::new("model.gguf")),
            Err(Error::Resource)
        ));
        assert!(matches!(
            Resources::new(&dir.0.join("runtime/../runtime"), &model),
            Err(Error::Resource)
        ));
        assert!(matches!(
            Resources::new(&rt, &dir.0.join("sub/../model.gguf")),
            Err(Error::Resource)
        ));

        #[cfg(unix)]
        {
            let sym_rt = dir.0.join("sym_runtime");
            std::os::unix::fs::symlink(&rt, &sym_rt).unwrap();
            assert!(matches!(
                Resources::new(&sym_rt, &model),
                Err(Error::Resource)
            ));

            let sym_model = dir.0.join("sym_model.gguf");
            std::os::unix::fs::symlink(&model, &sym_model).unwrap();
            assert!(matches!(
                Resources::new(&rt, &sym_model),
                Err(Error::Resource)
            ));

            let rt2 = dir.0.join("runtime2");
            fs::create_dir(&rt2).unwrap();
            std::os::unix::fs::symlink(&server, rt2.join(server_name)).unwrap();
            assert!(matches!(Resources::new(&rt2, &model), Err(Error::Resource)));
        }
    }

    #[test]
    fn error_formatting_never_leaks_canary_prompts_or_secrets() {
        let canary_prompt = "QEVU_CANARY_PROMPT_918273";
        let req = ChatRequest {
            messages: vec![Message {
                role: Role::User,
                content: "   ".into(),
            }],
            max_tokens: 32,
        };
        let err = req.validate().unwrap_err();
        assert!(!format!("{err} {err:?}").contains(canary_prompt));

        let oversized = ChatRequest {
            messages: vec![Message {
                role: Role::User,
                content: format!("{canary_prompt}{}", "x".repeat(MAX_CONTENT_BYTES)),
            }],
            max_tokens: 32,
        };
        let err = oversized.validate().unwrap_err();
        let rendered = format!("{err} {err:?}");
        assert!(!rendered.contains(canary_prompt));
    }
}

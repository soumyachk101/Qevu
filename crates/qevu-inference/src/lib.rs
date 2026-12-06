//! [INPUT]: Host-selected native bundle and a model already verified by the model manager.
//! [OUTPUT]: Runtime lifecycle, qualified profiles, measured turn budgets, bounded chat generations and terminal results.
//! [POS]: Private inference boundary. The desktop host owns one Runtime per application.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

mod budget;
mod process;
mod stream;
mod transport;

pub use budget::TurnBudget;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fmt;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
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
    Limit,
    Context,
    Busy,
    Stopped,
    Stale,
    Disconnected,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for Error {}

#[derive(Clone)]
pub struct Resources {
    server: PathBuf,
    model: PathBuf,
}

impl Resources {
    /// Both paths must be native-host selections in trusted storage. The caller owns
    /// model digest verification and bundle integrity (including all sibling libraries).
    pub fn new(runtime_dir: &Path, verified_model: &Path) -> Result<Self, Error> {
        if !runtime_dir.is_absolute() || !verified_model.is_absolute() {
            return Err(Error::Resource);
        }
        let dir = runtime_dir.canonicalize().map_err(|_| Error::Resource)?;
        let name = if cfg!(windows) {
            "llama-server.exe"
        } else {
            "llama-server"
        };
        let server = dir.join(name).canonicalize().map_err(|_| Error::Resource)?;
        let model = verified_model.canonicalize().map_err(|_| Error::Resource)?;
        if server.parent() != Some(dir.as_path())
            || !server.is_file()
            || !model.is_file()
            || model.to_str().is_none()
            || model.metadata().map_err(|_| Error::Resource)?.len() != 3_349_516_256
        {
            return Err(Error::Resource);
        }
        Ok(Self { server, model })
    }

    fn verify_server(&self, backend: Backend) -> Result<(), Error> {
        let digest = if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            "685941b8df982e4e205fd20492f9aaa9418f2d1224ba3d311a686abd0edb0439"
        } else if cfg!(all(windows, target_arch = "x86_64")) && backend == Backend::Cpu {
            "38c5affb81c9a8f88f5538c7d11bc445e13bc46a2c6eda05694b8b31a8d45995"
        } else {
            return Err(Error::Unsupported);
        };
        let file = std::fs::File::open(&self.server).map_err(|_| Error::Resource)?;
        let mut hash = Sha256::new();
        let mut reader = file.take(128 * 1024 * 1024 + 1);
        let mut buffer = [0; 32768];
        loop {
            let size = reader.read(&mut buffer).map_err(|_| Error::Resource)?;
            if size == 0 {
                break;
            }
            hash.update(&buffer[..size]);
        }
        if reader.limit() == 0 || hex::encode(hash.finalize()) != digest {
            return Err(Error::Identity);
        }
        Ok(())
    }
}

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
        if !state.retired {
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
}

impl Runtime {
    pub fn new(resources: Resources) -> Self {
        Self {
            resources,
            session: None,
            active: None,
            status: Status::Stopped,
        }
    }

    pub async fn start(&mut self, profile: Profile) -> Result<(), Error> {
        if self.session.is_some() {
            return Err(Error::Busy);
        }
        let Profile::Text4096(backend) = profile;
        match timeout(Duration::from_secs(180), self.connect(backend))
            .await
            .unwrap_or(Err(Error::Timeout))
        {
            Ok(session) => {
                self.session = Some(Arc::new(session));
                self.status = Status::Ready(profile);
                Ok(())
            }
            Err(error) => {
                self.status = Status::Failed(error);
                Err(error)
            }
        }
    }

    async fn connect(&self, backend: Backend) -> Result<Session, Error> {
        let resources = self.resources.clone();
        tokio::task::spawn_blocking(move || resources.verify_server(backend))
            .await
            .map_err(|_| Error::Process)??;
        let mut secret = [0; 32];
        let mut nonce = [0; 16];
        getrandom::fill(&mut secret).map_err(|_| Error::Random)?;
        getrandom::fill(&mut nonce).map_err(|_| Error::Random)?;
        let key = hex::encode(secret);
        let alias = format!("qevu-{}", hex::encode(nonce));
        let (process, address) = process::launch(&self.resources, backend, &key, &alias)?;
        let port = match address.await {
            Ok(port) => port?,
            Err(_) => return Err(process.alive().err().unwrap_or(Error::Binding)),
        };
        let session = Session {
            process,
            port,
            key,
            alias,
        };
        timeout(
            Duration::from_secs(10),
            session.identity(&self.resources.model),
        )
        .await
        .map_err(|_| Error::Timeout)??;
        Ok(session)
    }

    pub fn status(&mut self) -> Status {
        if let Some(session) = &self.session {
            if let Err(error) = session.process.alive() {
                if let Some(active) = self.active.take() {
                    active.interrupt(Terminal::Failed(error));
                }
                self.session = None;
                self.status = Status::Failed(error);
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

    pub fn generate(&mut self, request: ChatRequest) -> Result<Generation, Error> {
        let profile = self.ready_profile()?;
        request.validate()?;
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
                result = timeout(Duration::from_secs(180), session.generate(request, tx)) => result.unwrap_or(Err(Error::Timeout)),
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
                return Err(error);
            }
        }
        self.session = None;
        self.status = Status::Stopped;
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
            resources: Resources {
                server: PathBuf::new(),
                model: PathBuf::new(),
            },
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
}

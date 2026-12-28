//! [INPUT]: Installed model ID, selected profile and verified file leases.
//! [OUTPUT]: Runtime start, model switch, selection identity and observable load state.
//! [POS]: Stages files before replacing the single child and reopens the prior files on failure.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::resources::Files;
use crate::{process, Backend, Error, Profile, Resources, Runtime, Session, Status};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::timeout;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ModelState {
    Stopped,
    Loading {
        model_id: String,
    },
    Ready {
        model_id: String,
    },
    Failed {
        model_id: String,
        error: Error,
        active_model_id: Option<String>,
    },
}

impl Runtime {
    /// The committed selection. A failed switch never commits the candidate.
    pub fn model_id(&self) -> &str {
        &self.resources.chat.id
    }

    /// Subscribe before awaiting start or switch. Status reports the live child separately.
    pub fn model_state(&self) -> watch::Receiver<ModelState> {
        self.model_state.subscribe()
    }

    pub fn has_loaded_projector(&self) -> bool {
        self.session
            .as_ref()
            .is_some_and(|s| s.files.projector.is_some())
    }

    fn report_ready(&self) {
        self.model_state.send_replace(ModelState::Ready {
            model_id: self.model_id().to_owned(),
        });
    }

    pub(crate) fn report_failure(&self, model_id: String, error: Error) {
        self.model_state.send_replace(ModelState::Failed {
            model_id,
            error,
            active_model_id: self.session.as_ref().map(|s| s.chat_model.id.clone()),
        });
    }

    pub async fn start(&mut self, profile: Profile) -> Result<(), Error> {
        if self.session.is_some() {
            return Err(Error::Busy);
        }
        self.load(self.resources.clone(), profile).await
    }

    /// Switch a ready installed runtime. Finish or cancel the current generation first.
    /// If the new child fails, restore the prior selection on the same backend.
    pub async fn switch_model(&mut self, model_id: &str) -> Result<(), Error> {
        let profile = self.ready_profile()?;
        if model_id == self.model_id() {
            self.report_ready();
            return Ok(());
        }
        let target = self.resources.selected(model_id).inspect_err(|error| {
            self.report_failure(model_id.to_owned(), *error);
        })?;
        self.load(target, profile).await
    }

    async fn load(&mut self, target: Resources, profile: Profile) -> Result<(), Error> {
        let mut pending = Pending::new(self, target.chat.id.clone());
        let resources = target.clone();
        let files = tokio::task::spawn_blocking(move || resources.acquire()).await;
        let files_failed = !matches!(&files, Ok(Ok(_)));
        let result = match files {
            Ok(Ok(files)) => {
                pending
                    .runtime
                    .replace(target, files, profile, connect)
                    .await
            }
            Ok(Err(error)) => Err(error),
            Err(_) => Err(Error::Process),
        };
        let model_id = pending.model_id.take().unwrap();
        match result {
            Ok(()) => pending.runtime.report_ready(),
            Err(error) => {
                if pending.runtime.session.is_none() && files_failed {
                    pending.runtime.status = Status::Failed(error);
                }
                pending.runtime.report_failure(model_id, error);
            }
        }
        result
    }

    async fn replace<F, Fut>(
        &mut self,
        target: Resources,
        files: Arc<Files>,
        profile: Profile,
        open: F,
    ) -> Result<(), Error>
    where
        F: Fn(Resources, Arc<Files>, Backend) -> Fut,
        Fut: Future<Output = Result<Session, Error>>,
    {
        let Profile::Text4096(backend) = profile;
        let previous = if let Some(session) = &self.session {
            session.process.stop()?;
            Some(session.files.clone())
        } else {
            None
        };
        self.session = None;
        self.status = Status::Stopped;
        match open(target.clone(), files, backend).await {
            Ok(session) => {
                self.resources = target;
                self.session = Some(Arc::new(session));
                self.status = Status::Ready(profile);
                Ok(())
            }
            Err(error) => {
                self.status = Status::Failed(error);
                if let Some(files) = previous {
                    match open(self.resources.clone(), files, backend).await {
                        Ok(session) => {
                            self.session = Some(Arc::new(session));
                            self.status = Status::Ready(profile);
                        }
                        Err(rollback) => self.status = Status::Failed(rollback),
                    }
                }
                Err(error)
            }
        }
    }
}

// A dropped load future cannot leave subscribers waiting on Loading. If shutdown
// already ran, start() can retry the unchanged selection with freshly verified files.
struct Pending<'a> {
    runtime: &'a mut Runtime,
    model_id: Option<String>,
}

impl<'a> Pending<'a> {
    fn new(runtime: &'a mut Runtime, model_id: String) -> Self {
        runtime.model_state.send_replace(ModelState::Loading {
            model_id: model_id.clone(),
        });
        Self {
            runtime,
            model_id: Some(model_id),
        }
    }
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if let Some(model_id) = self.model_id.take() {
            self.runtime.report_failure(model_id, Error::Stopped);
        }
    }
}

async fn connect(
    resources: Resources,
    files: Arc<Files>,
    backend: Backend,
) -> Result<Session, Error> {
    timeout(Duration::from_secs(180), async move {
        let bundle = resources.clone();
        tokio::task::spawn_blocking(move || bundle.verify_server(backend))
            .await
            .map_err(|_| Error::Process)??;
        let mut secret = [0; 32];
        let mut nonce = [0; 16];
        getrandom::fill(&mut secret).map_err(|_| Error::Random)?;
        getrandom::fill(&mut nonce).map_err(|_| Error::Random)?;
        let key = hex::encode(secret);
        let alias = format!("qevu-{}", hex::encode(nonce));
        let (process, address) = process::launch(&resources, &files, backend, &key, &alias)?;
        let port = match address.await {
            Ok(port) => port?,
            Err(_) => return Err(process.alive().err().unwrap_or(Error::Binding)),
        };
        let mut session = Session {
            process,
            files,
            chat_model: resources.chat,
            port,
            key,
            alias,
            vision_supported: false,
        };
        timeout(Duration::from_secs(10), session.identity())
            .await
            .map_err(|_| Error::Timeout)??;
        Ok(session)
    })
    .await
    .map_err(|_| Error::Timeout)?
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::process::tests::spawn_sleeping_child;
    use qevu_models::ModelManager;
    use std::fs;

    pub(crate) const QWEN: &str = "Qwen/Qwen2.5-1.5B-Instruct-GGUF";
    pub(crate) const PHI: &str = "microsoft/Phi-3-mini-4k-instruct-gguf";

    pub(crate) fn installed(id: &str) -> (tempfile::TempDir, Resources) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let server = if cfg!(windows) {
            "llama-server.exe"
        } else {
            "llama-server"
        };
        fs::write(root.join(server), b"fixture").unwrap();
        let manager = Arc::new(ModelManager::open(&root).unwrap());
        let resources = Resources::installed(&root, manager, id).unwrap();
        (dir, resources)
    }

    fn session(resources: Resources, files: Arc<Files>) -> Session {
        Session {
            process: spawn_sleeping_child(),
            files,
            chat_model: resources.chat,
            port: 0,
            key: String::new(),
            alias: "fixture".into(),
            vision_supported: false,
        }
    }

    const PROFILE: Profile = Profile::Text4096(Backend::Cpu);

    fn ready(resources: Resources) -> Runtime {
        let files = Resources::fixture().acquire().unwrap();
        let mut runtime = Runtime::new(resources.clone());
        runtime.session = Some(Arc::new(session(resources, files)));
        runtime.status = Status::Ready(PROFILE);
        runtime.report_ready();
        runtime
    }

    #[test]
    fn cancelled_preflight_clears_loading_and_preserves_the_selection() {
        let (_dir, resources) = installed(QWEN);
        let mut runtime = ready(resources);
        let state = runtime.model_state();
        let pending = Pending::new(&mut runtime, PHI.into());
        assert_eq!(
            *state.borrow(),
            ModelState::Loading {
                model_id: PHI.into()
            }
        );
        drop(pending);
        assert_eq!(
            *state.borrow(),
            ModelState::Failed {
                model_id: PHI.into(),
                error: Error::Stopped,
                active_model_id: Some(QWEN.into()),
            }
        );
        assert_eq!(runtime.status(), Status::Ready(PROFILE));
    }

    #[tokio::test]
    async fn missing_and_unknown_models_leave_the_ready_child_untouched() {
        let (_dir, resources) = installed(QWEN);
        let mut runtime = ready(resources);
        let state = runtime.model_state();
        let original = runtime.session.clone().unwrap();
        runtime.switch_model(QWEN).await.unwrap();
        assert_eq!(
            *state.borrow(),
            ModelState::Ready {
                model_id: QWEN.into()
            }
        );
        assert_eq!(
            runtime.switch_model("../model.gguf").await,
            Err(Error::UnsupportedModel)
        );
        assert_eq!(runtime.switch_model(PHI).await, Err(Error::ModelMissing));
        assert_eq!(
            *state.borrow(),
            ModelState::Failed {
                model_id: PHI.into(),
                error: Error::ModelMissing,
                active_model_id: Some(QWEN.into()),
            }
        );
        assert_eq!(runtime.status(), Status::Ready(PROFILE));
        assert!(Arc::ptr_eq(&original, runtime.session.as_ref().unwrap()));
        assert_eq!(runtime.model_id(), QWEN);
    }

    #[tokio::test]
    async fn failed_identity_reopens_previous_files_after_reaping_the_child() {
        let (_dir, resources) = installed(QWEN);
        let target = resources.selected(PHI).unwrap();
        let mut runtime = ready(resources);
        let previous = runtime.session.as_ref().unwrap();
        let original = previous.process.clone();
        let previous_files = previous.files.clone();
        let candidate = Resources::fixture().acquire().unwrap();
        let weak = Arc::downgrade(&candidate);
        let result = runtime
            .replace(target, candidate, PROFILE, |resources, files, _| {
                assert!(matches!(original.alive(), Err(Error::Exited(_))));
                async move {
                    if resources.chat.id == PHI {
                        return Err(Error::TemplateMismatch);
                    }
                    Ok(session(resources, files))
                }
            })
            .await;
        assert_eq!(result, Err(Error::TemplateMismatch));
        assert!(weak.upgrade().is_none());
        assert_eq!(runtime.model_id(), QWEN);
        assert_eq!(runtime.status(), Status::Ready(PROFILE));
        assert!(Arc::ptr_eq(
            &previous_files,
            &runtime.session.as_ref().unwrap().files
        ));
    }

    #[tokio::test]
    async fn successful_switch_commits_target_and_stop_releases_its_files() {
        let (_dir, resources) = installed(QWEN);
        let target = resources.selected(PHI).unwrap();
        let mut runtime = ready(resources);
        let files = Resources::fixture().acquire().unwrap();
        let weak = Arc::downgrade(&files);
        runtime
            .replace(target, files, PROFILE, |resources, files, _| async move {
                Ok(session(resources, files))
            })
            .await
            .unwrap();
        assert_eq!(runtime.model_id(), PHI);
        assert!(weak.upgrade().is_some());
        runtime.stop().unwrap();
        assert!(weak.upgrade().is_none());
    }
}

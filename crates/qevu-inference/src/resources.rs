//! [INPUT]: Trusted runtime directory, embedded GGUF metadata and qevu-models read leases.
//! [OUTPUT]: Resources, per-model chat constraints and files held through child shutdown.
//! [POS]: Resolves installed selections without importing or downloading any artifacts.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::budget::{CONTEXT_TOKENS, SAFETY_MARGIN};
use crate::{Backend, Error, Message, Role, MAX_OUTPUT};
use qevu_models::{ArtifactId, Error as ModelError, ModelManager, ReadLease};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs::{self, Metadata};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

fn is_link_or_reparse(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn has_parent_segment(path: &Path) -> bool {
    path.as_os_str()
        .to_string_lossy()
        .split(['/', '\\'])
        .any(|seg| seg == "..")
        || path.components().any(|c| c == Component::ParentDir)
}

fn reject_parent_or_link(path: &Path, expect_dir: bool) -> Result<(), Error> {
    if !path.is_absolute() || has_parent_segment(path) {
        return Err(Error::Resource);
    }
    let meta = fs::symlink_metadata(path).map_err(|_| Error::Resource)?;
    if is_link_or_reparse(&meta) {
        return Err(Error::Resource);
    }
    if expect_dir && !meta.is_dir() {
        return Err(Error::Resource);
    }
    if !expect_dir && !meta.is_file() {
        return Err(Error::Resource);
    }
    Ok(())
}

impl Resources {
    pub(crate) fn verify_server(&self, backend: Backend) -> Result<(), Error> {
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

#[derive(Deserialize)]
struct Gemma {
    model_id: String,
    files: Vec<qevu_models::Artifact>,
    tested_capabilities: Tested,
}

#[derive(Deserialize)]
struct Tested {
    max_context_tokens: u32,
    template_version: String,
}

impl Gemma {
    fn pinned() -> Result<Self, Error> {
        serde_json::from_str(include_str!("../../../runtime/gemma-e2b.json"))
            .map_err(|_| Error::Identity)
    }

    fn bytes(&self, role: ArtifactId) -> Result<u64, Error> {
        self.files
            .iter()
            .find(|file| file.role == role)
            .map(|file| file.bytes)
            .ok_or(Error::Identity)
    }

    fn chat(self) -> ChatModel {
        ChatModel {
            id: self.model_id,
            gemma: true,
            supports_system_role: true,
            context: self
                .tested_capabilities
                .max_context_tokens
                .min(CONTEXT_TOKENS),
            template_sha: self.tested_capabilities.template_version,
        }
    }
}

#[derive(Clone)]
pub(crate) struct ChatModel {
    pub id: String,
    pub gemma: bool,
    pub context: u32,
    pub template_sha: String,
    supports_system_role: bool,
}

impl ChatModel {
    pub(crate) fn resolve(manager: &ModelManager, id: &str) -> Result<Self, Error> {
        let manifest = manager.model(id).map_err(|_| Error::UnsupportedModel)?;
        if manifest.model_id == manager.manifest().model_id {
            return Ok(Gemma::pinned()?.chat());
        }
        let caps = &manifest.candidate_capabilities;
        if !matches!(manifest.architecture.as_deref(), Some("qwen2" | "phi3"))
            || caps.max_context_tokens <= u32::from(MAX_OUTPUT) + SAFETY_MARGIN
            || caps
                .max_generation_tokens
                .is_some_and(|n| n < u32::from(MAX_OUTPUT))
        {
            return Err(Error::UnsupportedModel);
        }
        Ok(Self {
            id: manifest.model_id.clone(),
            gemma: false,
            context: caps.max_context_tokens.min(CONTEXT_TOKENS),
            template_sha: caps
                .template_sha256
                .clone()
                .ok_or(Error::UnsupportedModel)?,
            supports_system_role: caps.supports_system_role.ok_or(Error::UnsupportedModel)?,
        })
    }

    pub(crate) fn check_messages(&self, messages: &[Message]) -> Result<(), Error> {
        if !self.supports_system_role && messages.iter().any(|m| matches!(m.role, Role::System)) {
            return Err(Error::UnsupportedSystemRole);
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct Resources {
    pub(crate) server: PathBuf,
    pub(crate) chat: ChatModel,
    source: Source,
}

#[derive(Clone)]
enum Source {
    Installed(Arc<ModelManager>),
    External(Arc<Files>),
}

pub(crate) struct Files {
    pub model: PathBuf,
    pub projector: Option<PathBuf>,
    _leases: Option<(ReadLease, Option<ReadLease>)>,
}

fn server_path(runtime_dir: &Path) -> Result<PathBuf, Error> {
    reject_parent_or_link(runtime_dir, true)?;
    let dir = runtime_dir.canonicalize().map_err(|_| Error::Resource)?;
    let name = if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    };
    reject_parent_or_link(&runtime_dir.join(name), false)?;
    let server = dir.join(name).canonicalize().map_err(|_| Error::Resource)?;
    if server.parent() != Some(dir.as_path()) || !server.is_file() {
        return Err(Error::Resource);
    }
    Ok(server)
}

fn checked_file(path: &Path, bytes: u64) -> Result<PathBuf, Error> {
    reject_parent_or_link(path, false)?;
    let file = path.canonicalize().map_err(|_| Error::Resource)?;
    if !file.is_file()
        || file.to_str().is_none()
        || file.metadata().map_err(|_| Error::Resource)?.len() != bytes
    {
        return Err(Error::Resource);
    }
    Ok(file)
}

impl Resources {
    /// Use the host-verified native bundle. Start and restart obtain fresh verified leases.
    pub fn installed(
        runtime_dir: &Path,
        manager: Arc<ModelManager>,
        model_id: &str,
    ) -> Result<Self, Error> {
        Ok(Self {
            server: server_path(runtime_dir)?,
            chat: ChatModel::resolve(&manager, model_id)?,
            source: Source::Installed(manager),
        })
    }

    /// Compatibility entry for Gemma qualification. The host verifies the bundle and
    /// model digest and retains any external leases until the runtime stops.
    pub fn new(runtime_dir: &Path, verified_model: &Path) -> Result<Self, Error> {
        let gemma = Gemma::pinned()?;
        let model = checked_file(verified_model, gemma.bytes(ArtifactId::Text)?)?;
        Ok(Self {
            server: server_path(runtime_dir)?,
            chat: gemma.chat(),
            source: Source::External(Arc::new(Files {
                model,
                projector: None,
                _leases: None,
            })),
        })
    }

    pub fn with_projector(mut self, verified_projector: &Path) -> Result<Self, Error> {
        let Source::External(files) = &self.source else {
            return Err(Error::Unsupported);
        };
        let bytes = Gemma::pinned()?.bytes(ArtifactId::Projector)?;
        self.source = Source::External(Arc::new(Files {
            model: files.model.clone(),
            projector: Some(checked_file(verified_projector, bytes)?),
            _leases: None,
        }));
        Ok(self)
    }

    /// External projector only. Installed projectors are leased during startup.
    pub fn projector(&self) -> Option<&Path> {
        match &self.source {
            Source::External(files) => files.projector.as_deref(),
            Source::Installed(_) => None,
        }
    }

    pub(crate) fn selected(&self, id: &str) -> Result<Self, Error> {
        let Source::Installed(manager) = &self.source else {
            return Err(Error::UnsupportedModel);
        };
        Ok(Self {
            chat: ChatModel::resolve(manager, id)?,
            ..self.clone()
        })
    }

    pub(crate) fn acquire(&self) -> Result<Arc<Files>, Error> {
        let manager = match &self.source {
            Source::External(files) => return Ok(files.clone()),
            Source::Installed(manager) => manager,
        };
        let text = manager
            .lease_model(&self.chat.id)
            .map_err(|err| match err {
                ModelError::UnknownModel => Error::UnsupportedModel,
                ModelError::Missing => Error::ModelMissing,
                ModelError::DigestMismatch | ModelError::SizeMismatch => Error::ModelCorrupt,
                ModelError::Busy => Error::Busy,
                _ => Error::Resource,
            })?;
        let manifest = manager
            .model(&self.chat.id)
            .map_err(|_| Error::UnsupportedModel)?;
        let model = checked_file(text.path(), manifest.text().bytes)?;
        let projector = if self.chat.gemma {
            manager.lease(ArtifactId::Projector).ok()
        } else {
            None
        };
        let path = match &projector {
            Some(lease) => Some(checked_file(
                lease.path(),
                Gemma::pinned()?.bytes(ArtifactId::Projector)?,
            )?),
            None => None,
        };
        Ok(Arc::new(Files {
            model,
            projector: path,
            _leases: Some((text, projector)),
        }))
    }

    #[cfg(test)]
    pub(crate) fn fixture() -> Self {
        Self {
            server: PathBuf::from("/tmp/qevu-rt/llama-server"),
            chat: Gemma::pinned().unwrap().chat(),
            source: Source::External(Arc::new(Files {
                model: PathBuf::from("/tmp/qevu-rt/model.gguf"),
                projector: None,
                _leases: None,
            })),
        }
    }
}

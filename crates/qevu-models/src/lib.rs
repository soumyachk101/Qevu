//! [INPUT]: Embedded model catalog, trusted host grants and app-data directory.
//! [OUTPUT]: Catalog, verified per-model installation, cancellation and shared read leases.
//! [POS]: Rust host boundary. Run filesystem and transfer operations on blocking workers.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

mod catalog;
mod network;
mod store;
pub mod updates;

pub use catalog::{Artifact, CandidateCapabilities, Manifest};
pub use network::ModelDownload;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::watch;

const PINNED_MANIFEST: &str = include_str!("../../../runtime/gemma-e2b.json");

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    InvalidManifest,
    UnknownModel,
    UnsafePath,
    DestinationDenied,
    Missing,
    Busy,
    NoSpace,
    Storage,
    Network,
    Timeout,
    InvalidResponse,
    SizeMismatch,
    DigestMismatch,
    Cancelled,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for Error {}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ArtifactId {
    Text,
    Projector,
}

/// Construct only after the host approves network access for this specific artifact.
/// Consumed by one transfer. Never deserialize a grant from IPC.
pub struct DownloadGrant(ArtifactId);

impl DownloadGrant {
    pub fn host_approved(id: ArtifactId) -> Self {
        Self(id)
    }
}

/// Open the native file-picker selection before handing it to a model worker.
pub struct ApprovedFile(File);

impl ApprovedFile {
    pub fn open(path: &Path) -> Result<Self> {
        Ok(Self(store::read(path)?.ok_or(Error::Missing)?))
    }
}

#[derive(Clone)]
pub struct Cancellation(watch::Sender<bool>);

impl Default for Cancellation {
    fn default() -> Self {
        Self(watch::channel(false).0)
    }
}

impl Cancellation {
    pub fn cancel(&self) {
        self.0.send_replace(true);
    }

    fn check(&self) -> Result<()> {
        if *self.0.borrow() {
            Err(Error::Cancelled)
        } else {
            Ok(())
        }
    }

    async fn cancelled(&self) {
        let mut rx = self.0.subscribe();
        let _ = rx.wait_for(|v| *v).await;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Downloading,
    Importing,
    Verifying,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Progress {
    pub role: ArtifactId,
    pub phase: Phase,
    pub completed: u64,
    pub total: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ModelProgress {
    pub model_id: String,
    #[serde(flatten)]
    pub progress: Progress,
}

impl Artifact {
    fn progress(&self, phase: Phase, completed: u64) -> Progress {
        Progress {
            role: self.role,
            phase,
            completed,
            total: self.bytes,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Status {
    Missing,
    Partial { bytes: u64 },
    Busy,
    Corrupt,
    Ready,
}

pub struct ReadLease {
    path: PathBuf,
    _lock: File,
}

impl ReadLease {
    /// Keep this lease alive until the runtime has closed the file and released its mapping.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

struct Paths {
    active: PathBuf,
    part: PathBuf,
    tag: PathBuf,
    import: PathBuf,
    lock: PathBuf,
}

impl Paths {
    fn clear_download(&self) -> Result<()> {
        store::remove(&self.tag)?;
        store::remove(&self.part)
    }
}

pub struct ModelManager {
    root: PathBuf,
    models: Vec<Manifest>,
}

impl ModelManager {
    /// The host supplies its absolute, link-free app-data directory. Missing directories are created.
    pub fn open(app_data: &Path) -> Result<Self> {
        Self::from_catalog(app_data, PINNED_MANIFEST, catalog::PINNED_CATALOG)
    }

    fn from_catalog(app_data: &Path, default: &str, optional: &str) -> Result<Self> {
        let models = catalog::parse(default, optional)?;
        let root = store::root(app_data)?;
        let manager = Self { root, models };
        for spec in manager.catalog().iter().flat_map(Manifest::files) {
            let paths = manager.paths(spec);
            let _lock = match store::lock(&paths.lock, false) {
                Err(Error::Busy) => continue,
                result => result?,
            };
            store::remove(&paths.import)?;
            if network::validator(&paths, spec)?.is_none() {
                paths.clear_download()?;
            }
        }
        Ok(manager)
    }

    pub fn manifest(&self) -> &Manifest {
        &self.models[0]
    }

    pub fn list(&self) -> &[Artifact] {
        self.manifest().files()
    }

    fn artifact(&self, role: ArtifactId) -> &Artifact {
        self.list()
            .iter()
            .find(|f| f.role == role)
            .expect("validated role")
    }

    fn paths(&self, spec: &Artifact) -> Paths {
        let path = |suffix: &str| self.root.join(format!("{}{suffix}", spec.name));
        Paths {
            active: path(""),
            part: path(".part"),
            tag: path(".etag"),
            import: path(".import"),
            lock: path(".lock"),
        }
    }

    /// Verify the active file against the manifest, including after a restart.
    pub fn status(&self, id: ArtifactId) -> Result<Status> {
        self.artifact_status(self.artifact(id))
    }

    pub fn model_status(&self, model_id: &str) -> Result<Status> {
        self.artifact_status(self.model(model_id)?.text())
    }

    /// A startup hint for restoring a preference. Only the inventory and a verified lease establish readiness.
    pub fn has_model_file(&self, model_id: &str) -> Result<bool> {
        let spec = self.model(model_id)?.text();
        let paths = self.paths(spec);
        let _lock = store::lock(&paths.lock, true)?;
        match store::read(&paths.active)? {
            Some(file) => Ok(file.metadata()?.len() == spec.bytes),
            None => Ok(false),
        }
    }

    fn artifact_status(&self, spec: &Artifact) -> Result<Status> {
        let paths = self.paths(spec);
        let _lock = match store::lock(&paths.lock, true) {
            Err(Error::Busy) => return Ok(Status::Busy),
            result => result?,
        };
        if let Some(file) = store::read(&paths.active)? {
            return match verify(file, spec, &Cancellation::default(), &mut |_| {}) {
                Ok(()) => Ok(Status::Ready),
                Err(Error::DigestMismatch | Error::SizeMismatch) => Ok(Status::Corrupt),
                Err(e) => Err(e),
            };
        }
        Ok(match store::read(&paths.part)? {
            Some(f) => Status::Partial {
                bytes: f.metadata()?.len(),
            },
            None => Status::Missing,
        })
    }

    pub fn lease(&self, id: ArtifactId) -> Result<ReadLease> {
        self.lease_artifact(self.artifact(id))
    }

    pub fn lease_model(&self, model_id: &str) -> Result<ReadLease> {
        self.lease_artifact(self.model(model_id)?.text())
    }

    fn lease_artifact(&self, spec: &Artifact) -> Result<ReadLease> {
        let paths = self.paths(spec);
        let lock = store::lock(&paths.lock, true)?;
        verify(
            store::read(&paths.active)?.ok_or(Error::Missing)?,
            spec,
            &Cancellation::default(),
            &mut |_| {},
        )?;
        Ok(ReadLease {
            path: paths.active,
            _lock: lock,
        })
    }

    pub fn remove(&self, id: ArtifactId) -> Result<()> {
        Self::remove_artifact(self.paths(self.artifact(id)))
    }

    /// Remove the text artifact only. Gemma's projector has its own lifecycle.
    pub fn remove_model(&self, model_id: &str) -> Result<()> {
        Self::remove_artifact(self.paths(self.model(model_id)?.text()))
    }

    fn remove_artifact(paths: Paths) -> Result<()> {
        let _lock = store::lock(&paths.lock, false)?;
        paths.clear_download()?;
        store::remove(&paths.import)?;
        store::remove(&paths.active)
    }

    /// Discard only this artifact's staging files. Installed weights and lock persist.
    pub fn discard_partial(&self, id: ArtifactId) -> Result<()> {
        let paths = self.paths(self.artifact(id));
        let _lock = store::lock(&paths.lock, false)?;
        paths.clear_download()?;
        store::remove(&paths.import)
    }

    pub fn import(
        &self,
        id: ArtifactId,
        source: ApprovedFile,
        cancel: &Cancellation,
        progress: impl FnMut(Progress),
    ) -> Result<()> {
        self.import_artifact(self.artifact(id), source, cancel, progress)
    }

    pub fn import_model(
        &self,
        model_id: &str,
        source: ApprovedFile,
        cancel: &Cancellation,
        mut progress: impl FnMut(ModelProgress),
    ) -> Result<()> {
        let model = self.model(model_id)?;
        self.import_artifact(model.text(), source, cancel, |event| {
            progress(ModelProgress {
                model_id: model.model_id.clone(),
                progress: event,
            });
        })
    }

    // One writer per store bounds concurrent disk reservations across processes.
    fn writer(&self, paths: &Paths) -> Result<(File, File)> {
        let slot = store::lock(&self.root.join("transfer.lock"), false)?;
        let artifact = store::lock(&paths.lock, false)?;
        Ok((slot, artifact))
    }

    fn import_artifact(
        &self,
        spec: &Artifact,
        source: ApprovedFile,
        cancel: &Cancellation,
        mut progress: impl FnMut(Progress),
    ) -> Result<()> {
        let paths = self.paths(spec);
        let _locks = self.writer(&paths)?;
        let mut input = source.0;
        cancel.check()?;
        if input.metadata()?.len() != spec.bytes {
            return Err(Error::SizeMismatch);
        }
        store::remove(&paths.import)?;
        store::space(&self.root, spec.bytes)?;
        let mut out = store::new_file(&paths.import)?;
        let result = (|| {
            let mut copied = 0;
            let mut buf = vec![0; 128 * 1024];
            loop {
                cancel.check()?;
                let n = input.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                if copied + n as u64 > spec.bytes {
                    return Err(Error::SizeMismatch);
                }
                out.write_all(&buf[..n])?;
                copied += n as u64;
                progress(spec.progress(Phase::Importing, copied));
            }
            out.sync_all()?;
            drop(out);
            Self::install(&paths.import, &paths, spec, cancel, &mut progress)?;
            paths.clear_download()
        })();
        store::remove(&paths.import)?;
        result
    }

    fn install(
        staged: &Path,
        paths: &Paths,
        spec: &Artifact,
        cancel: &Cancellation,
        progress: &mut impl FnMut(Progress),
    ) -> Result<()> {
        verify(
            store::read(staged)?.ok_or(Error::Missing)?,
            spec,
            cancel,
            progress,
        )?;
        if let Some(active) = store::read(&paths.active)? {
            match verify(active, spec, cancel, &mut |_| {}) {
                Ok(()) => return Ok(()),
                Err(Error::DigestMismatch | Error::SizeMismatch) => (),
                Err(e) => return Err(e),
            }
        }
        cancel.check()?;
        store::promote(staged, &paths.active)
    }
}

fn verify(
    mut file: File,
    spec: &Artifact,
    cancel: &Cancellation,
    progress: &mut impl FnMut(Progress),
) -> Result<()> {
    if file.metadata()?.len() != spec.bytes {
        return Err(Error::SizeMismatch);
    }
    let mut digest = Sha256::new();
    let mut buf = vec![0; 256 * 1024];
    let mut bytes = 0;
    while bytes < spec.bytes {
        cancel.check()?;
        let n = file.read(&mut buf)?;
        if n == 0 || bytes + n as u64 > spec.bytes {
            return Err(Error::SizeMismatch);
        }
        digest.update(&buf[..n]);
        bytes += n as u64;
        progress(spec.progress(Phase::Verifying, bytes));
    }
    cancel.check()?;
    if file.read(&mut buf[..1])? != 0 {
        return Err(Error::SizeMismatch);
    }
    if hex::encode(digest.finalize()) != spec.sha256 {
        return Err(Error::DigestMismatch);
    }
    Ok(())
}

#[cfg(test)]
#[path = "../tests/fixtures/mod.rs"]
mod fixtures;

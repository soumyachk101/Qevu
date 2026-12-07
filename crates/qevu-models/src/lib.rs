//! [INPUT]: Embedded Gemma manifest, trusted host grants and app-data directory.
//! [OUTPUT]: Artifact inventory, verified installation, cancellation and runtime leases.
//! [POS]: Rust host boundary. Run filesystem and transfer operations on blocking workers.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

mod network;
mod store;
pub mod updates;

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

#[derive(Debug, Deserialize)]
pub struct Artifact {
    pub role: ArtifactId,
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
    pub url: String,
    #[serde(default)]
    pub optional: bool,
}

#[derive(Debug, Deserialize)]
pub struct Manifest {
    pub model_id: String,
    pub immutable_revision: String,
    pub license_id: String,
    pub license_url: String,
    files: Vec<Artifact>,
}

impl Manifest {
    fn parse(json: &str) -> Result<Self> {
        let manifest: Self = serde_json::from_str(json).map_err(|_| Error::InvalidManifest)?;
        let revision = &manifest.immutable_revision;
        if revision.len() != 40
            || !revision.bytes().all(|b| b.is_ascii_hexdigit())
            || manifest.files.len() != 2
        {
            return Err(Error::InvalidManifest);
        }
        for role in [ArtifactId::Text, ArtifactId::Projector] {
            let f = manifest
                .files
                .iter()
                .find(|f| f.role == role)
                .ok_or(Error::InvalidManifest)?;
            let url = format!(
                "https://huggingface.co/{}/resolve/{revision}/{}",
                manifest.model_id, f.name
            );
            if !f.name.ends_with(".gguf")
                || f.name.len() > 128
                || !f
                    .name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
                || !f.name.starts_with("gemma-")
                || f.optional != (role == ArtifactId::Projector)
                || f.sha256.len() != 64
                || !f.sha256.bytes().all(|b| b.is_ascii_hexdigit())
                || !(1..=8 * 1024_u64.pow(3)).contains(&f.bytes)
                || f.url != url
            {
                return Err(Error::InvalidManifest);
            }
        }
        if manifest.files[0]
            .name
            .eq_ignore_ascii_case(&manifest.files[1].name)
        {
            return Err(Error::InvalidManifest);
        }
        Ok(manifest)
    }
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
    manifest: Manifest,
}

impl ModelManager {
    /// The host supplies its absolute, link-free app-data directory. Missing directories are created.
    pub fn open(app_data: &Path) -> Result<Self> {
        Self::from_manifest(app_data, PINNED_MANIFEST)
    }

    fn from_manifest(app_data: &Path, json: &str) -> Result<Self> {
        let manifest = Manifest::parse(json)?;
        let root = store::root(app_data)?;
        let manager = Self { root, manifest };
        for spec in manager.list() {
            let (_, paths) = manager.entry(spec.role);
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
        &self.manifest
    }

    pub fn list(&self) -> &[Artifact] {
        &self.manifest.files
    }

    fn entry(&self, role: ArtifactId) -> (&Artifact, Paths) {
        let spec = self
            .list()
            .iter()
            .find(|f| f.role == role)
            .expect("validated role");
        let path = |suffix: &str| self.root.join(format!("{}{suffix}", spec.name));
        (
            spec,
            Paths {
                active: path(""),
                part: path(".part"),
                tag: path(".etag"),
                import: path(".import"),
                lock: path(".lock"),
            },
        )
    }

    /// Verify the active file against the manifest, including after a restart.
    pub fn status(&self, id: ArtifactId) -> Result<Status> {
        let (spec, paths) = self.entry(id);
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
        let (spec, paths) = self.entry(id);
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
        let (_, paths) = self.entry(id);
        let _lock = store::lock(&paths.lock, false)?;
        paths.clear_download()?;
        store::remove(&paths.import)?;
        store::remove(&paths.active)
    }

    /// Discard only this artifact's staging files. Installed weights and lock persist.
    pub fn discard_partial(&self, id: ArtifactId) -> Result<()> {
        let (_, paths) = self.entry(id);
        let _lock = store::lock(&paths.lock, false)?;
        paths.clear_download()?;
        store::remove(&paths.import)
    }

    pub fn import(
        &self,
        id: ArtifactId,
        source: ApprovedFile,
        cancel: &Cancellation,
        mut progress: impl FnMut(Progress),
    ) -> Result<()> {
        let (spec, paths) = self.entry(id);
        let _lock = store::lock(&paths.lock, false)?;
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
            self.install(&paths.import, &paths, spec, cancel, &mut progress)
        })();
        store::remove(&paths.import)?;
        result
    }

    fn install(
        &self,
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

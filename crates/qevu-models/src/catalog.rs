//! [INPUT]: Embedded Gemma manifest and versioned optional text model catalog.
//! [OUTPUT]: Validated model metadata, candidate chat limits, exact ID lookup and unique GGUF destinations.
//! [POS]: Only this module resolves model IDs. Runtime archives stay outside the catalog.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use super::{ArtifactId, Error, ModelManager, Result};
use serde::Deserialize;
use std::collections::HashSet;

pub(super) const PINNED_CATALOG: &str = include_str!("../../../runtime/models.json");

#[derive(Clone, Debug, Deserialize)]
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
    pub notice_url: Option<String>,
    pub model_card: String,
    #[serde(default)]
    pub publisher: String,
    #[serde(default)]
    pub model_name: String,
    #[serde(default)]
    pub quantization: String,
    pub qualification_status: Option<String>,
    pub architecture: Option<String>,
    pub candidate_capabilities: CandidateCapabilities,
    files: Vec<Artifact>,
}

#[derive(Debug, Deserialize)]
pub struct CandidateCapabilities {
    pub max_context_tokens: u32,
    pub max_generation_tokens: Option<u32>,
    pub template_sha256: Option<String>,
    pub supports_system_role: Option<bool>,
}

#[derive(Deserialize)]
struct OptionalCatalog {
    schema_version: u32,
    models: Vec<Manifest>,
}

fn safe_component(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && !name.ends_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

impl Manifest {
    pub(super) fn parse(json: &str) -> Result<Self> {
        let mut manifest: Self = serde_json::from_str(json).map_err(|_| Error::InvalidManifest)?;
        manifest.validate(true)?;
        // The original Gemma manifest predates catalog display metadata.
        manifest.publisher = "Google".into();
        manifest.model_name = "Gemma 4 E2B IT".into();
        manifest.quantization = "Q4_0".into();
        Ok(manifest)
    }

    fn validate(&self, default: bool) -> Result<()> {
        let revision = &self.immutable_revision;
        let expected_files = if default { 2 } else { 1 };
        let text_files = self.files.iter().filter(|f| f.role == ArtifactId::Text);
        if !self
            .model_id
            .split_once('/')
            .is_some_and(|(owner, repo)| safe_component(owner) && safe_component(repo))
            || revision.len() != 40
            || !revision.bytes().all(|b| b.is_ascii_hexdigit())
            || self.files.len() != expected_files
            || text_files.count() != 1
            || (!default
                && (self.publisher.is_empty()
                    || self.model_name.is_empty()
                    || self.quantization.is_empty()
                    || self.architecture.is_none()
                    || self.candidate_capabilities.supports_system_role.is_none()
                    || !self
                        .candidate_capabilities
                        .template_sha256
                        .as_ref()
                        .is_some_and(|sha| {
                            sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit())
                        })
                    || self.qualification_status.as_deref() != Some("unqualified")))
        {
            return Err(Error::InvalidManifest);
        }
        for f in &self.files {
            let url = format!(
                "https://huggingface.co/{}/resolve/{revision}/{}",
                self.model_id, f.name
            );
            if !safe_component(&f.name)
                || !f.name.ends_with(".gguf")
                || (default && !f.name.starts_with("gemma-"))
                || f.optional != (f.role == ArtifactId::Projector)
                || f.sha256.len() != 64
                || !f.sha256.bytes().all(|b| b.is_ascii_hexdigit())
                || !(1..=8 * 1024_u64.pow(3)).contains(&f.bytes)
                || f.url != url
            {
                return Err(Error::InvalidManifest);
            }
        }
        Ok(())
    }

    pub fn text(&self) -> &Artifact {
        self.files
            .iter()
            .find(|f| f.role == ArtifactId::Text)
            .expect("validated text role")
    }

    pub(super) fn files(&self) -> &[Artifact] {
        &self.files
    }
}

pub(super) fn parse(default: &str, catalog: &str) -> Result<Vec<Manifest>> {
    let catalog: OptionalCatalog =
        serde_json::from_str(catalog).map_err(|_| Error::InvalidManifest)?;
    if catalog.schema_version != 1 {
        return Err(Error::InvalidManifest);
    }
    let mut models = vec![Manifest::parse(default)?];
    for model in catalog.models {
        model.validate(false)?;
        models.push(model);
    }
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    for model in &models {
        if !ids.insert(model.model_id.as_str())
            || model
                .files
                .iter()
                .any(|f| !names.insert(f.name.to_ascii_lowercase()))
        {
            return Err(Error::InvalidManifest);
        }
    }
    Ok(models)
}

impl ModelManager {
    /// The default model comes first. Installation does not qualify a runtime profile.
    pub fn catalog(&self) -> &[Manifest] {
        &self.models
    }

    pub fn model(&self, model_id: &str) -> Result<&Manifest> {
        self.models
            .iter()
            .find(|m| m.model_id == model_id)
            .ok_or(Error::UnknownModel)
    }
}

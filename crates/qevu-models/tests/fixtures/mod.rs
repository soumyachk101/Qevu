//! [INPUT]: Temporary app-data roots, synthetic GGUF bytes and in-memory HTTP responses.
//! [OUTPUT]: Catalog lookup, per-model jobs, shared leases and HTTP protocol cases.
//! [POS]: Private crate tests. Production embeds only the pinned manifests.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use super::*;
use http::Response;
use network::Resume;
use reqwest::Url;
use std::fs;
use std::future::ready;

const DATA: &[u8] = b"GGUFsynthetic text artifact";
const TAG: &str = "\"fixture-v1\"";
const TEXT: ArtifactId = ArtifactId::Text;
const GEMMA: &str = "google/gemma-4-E2B-it-qat-q4_0-gguf";
const QWEN: &str = "Qwen/Qwen2.5-1.5B-Instruct-GGUF";
const PHI: &str = "microsoft/Phi-3-mini-4k-instruct-gguf";

struct Fixture {
    _dir: tempfile::TempDir,
    root: PathBuf,
    manager: ModelManager,
    manifest: String,
    optional: String,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let mut json: serde_json::Value = serde_json::from_str(PINNED_MANIFEST).unwrap();
        for file in json["files"].as_array_mut().unwrap() {
            file["bytes"] = DATA.len().into();
            file["sha256"] = hex::encode(Sha256::digest(DATA)).into();
        }
        let manifest = json.to_string();
        let mut catalog: serde_json::Value = serde_json::from_str(catalog::PINNED_CATALOG).unwrap();
        for model in catalog["models"].as_array_mut().unwrap() {
            let file = &mut model["files"][0];
            file["bytes"] = DATA.len().into();
            file["sha256"] = hex::encode(Sha256::digest(DATA)).into();
        }
        let optional = catalog.to_string();
        let manager = ModelManager::from_catalog(&root, &manifest, &optional).unwrap();
        Self {
            _dir: dir,
            root,
            manager,
            manifest,
            optional,
        }
    }

    fn reopen(&self) -> Result<ModelManager> {
        ModelManager::from_catalog(&self.root, &self.manifest, &self.optional)
    }

    fn paths(&self) -> Paths {
        self.manager.paths(self.manager.artifact(TEXT))
    }

    fn job(&self, model_id: &str) -> ModelDownload {
        self.manager.approve_model_download(model_id).unwrap()
    }

    fn import(&self, id: ArtifactId, bytes: &[u8]) -> Result<()> {
        let selected = self.root.join("selected.gguf");
        fs::write(&selected, bytes).unwrap();
        self.manager.import(
            id,
            ApprovedFile::open(&selected)?,
            &Cancellation::default(),
            |_| {},
        )
    }

    fn seed_partial(&self, prefix: &[u8]) {
        let spec = self.manager.artifact(TEXT);
        let paths = self.paths();
        fs::write(&paths.part, prefix).unwrap();
        fs::write(&paths.tag, format!("{}\n{TAG}", spec.sha256)).unwrap();
    }

    async fn receive(&self, expect_resume: bool, response: reqwest::Response) -> Result<()> {
        self.job(GEMMA)
            .transfer(&mut |_| {}, |r| {
                assert_eq!(r.is_some(), expect_resume);
                if let Some(r) = r {
                    assert_eq!(
                        r,
                        Resume {
                            offset: 4,
                            tag: TAG.into()
                        }
                    );
                }
                ready(Ok(response))
            })
            .await
    }
}

fn reply(status: u16, tag: &str, range: Option<&str>, bytes: &[u8]) -> reqwest::Response {
    let mut builder = Response::builder().status(status).header("etag", tag);
    if let Some(value) = range {
        builder = builder.header("content-range", value);
    }
    builder.body(bytes.to_vec()).unwrap().into()
}

#[test]
fn offline_import_rejects_bad_replacements_and_keeps_roles_independent() {
    let f = Fixture::new();
    f.import(TEXT, DATA).unwrap();
    for (bad, expected) in [
        (vec![0; DATA.len()], Error::DigestMismatch),
        (DATA[1..].to_vec(), Error::SizeMismatch),
    ] {
        assert_eq!(f.import(TEXT, &bad), Err(expected));
    }
    let reopened = f.reopen().unwrap();
    assert_eq!(reopened.status(TEXT).unwrap(), Status::Ready);
    assert_eq!(
        reopened.status(ArtifactId::Projector).unwrap(),
        Status::Missing
    );
    let lease = reopened.lease(TEXT).unwrap();
    assert_eq!(fs::read(lease.path()).unwrap(), DATA);
    let other_read = f.manager.lease(TEXT).unwrap();
    assert_eq!(f.manager.remove(TEXT), Err(Error::Busy));
    assert_eq!(f.import(TEXT, DATA), Err(Error::Busy));
    f.import(ArtifactId::Projector, DATA).unwrap();
    drop((lease, other_read));
    reopened.remove(TEXT).unwrap();
    assert_eq!(f.manager.status(TEXT).unwrap(), Status::Missing);
    assert_eq!(
        f.manager.status(ArtifactId::Projector).unwrap(),
        Status::Ready
    );
}

#[test]
fn rechecks_integrity_after_restart_for_runtime() {
    let f = Fixture::new();
    f.import(TEXT, DATA).unwrap();
    fs::write(f.paths().active, vec![0; DATA.len()]).unwrap();
    let reopened = f.reopen().unwrap();
    assert_eq!(reopened.status(TEXT).unwrap(), Status::Corrupt);
    assert!(matches!(reopened.lease(TEXT), Err(Error::DigestMismatch)));
}

#[tokio::test]
async fn resumes_with_exact_range_or_restarts_on_full_response() {
    for full in [false, true] {
        let f = Fixture::new();
        f.seed_partial(&DATA[..4]);
        let range = format!("bytes 4-{}/{}", DATA.len() - 1, DATA.len());
        let msg = if full {
            reply(200, "\"new\"", None, DATA)
        } else {
            reply(206, TAG, Some(&range), &DATA[4..])
        };
        f.receive(true, msg).await.unwrap();
        assert_eq!(
            fs::read(f.manager.lease(TEXT).unwrap().path()).unwrap(),
            DATA
        );
    }
}

#[tokio::test]
async fn malformed_partial_responses_and_corrupt_streams_never_promote() {
    let range = format!("bytes 4-{}/{}", DATA.len() - 1, DATA.len());
    for (message, error) in [
        (reply(206, TAG, None, &DATA[4..]), Error::InvalidResponse),
        (
            reply(206, TAG, Some("bytes 2-4/*"), &DATA[4..]),
            Error::InvalidResponse,
        ),
        (
            reply(206, "\"changed\"", Some(&range), &DATA[4..]),
            Error::InvalidResponse,
        ),
        (
            reply(206, "W/\"weak\"", Some(&range), &DATA[4..]),
            Error::InvalidResponse,
        ),
        (reply(200, TAG, None, &DATA[1..]), Error::SizeMismatch),
        (
            reply(200, TAG, None, &vec![0; DATA.len() + 1]),
            Error::SizeMismatch,
        ),
        (
            reply(200, TAG, None, &vec![0; DATA.len()]),
            Error::DigestMismatch,
        ),
        (
            Response::builder()
                .status(200)
                .header("content-length", "17")
                .body(DATA.to_vec())
                .unwrap()
                .into(),
            Error::SizeMismatch,
        ),
    ] {
        let f = Fixture::new();
        f.seed_partial(&DATA[..4]);
        assert_eq!(f.receive(true, message).await, Err(error));
        assert_eq!(f.manager.status(TEXT).unwrap(), Status::Missing);
    }
}

#[tokio::test]
async fn interrupted_stream_preserves_progress_and_excludes_other_writers() {
    let f = Fixture::new();
    let other = f.reopen().unwrap();
    let job = f.job(GEMMA);
    let cancel = job.cancellation();
    let mut written = Vec::new();
    let result = job
        .transfer(
            &mut |p| {
                if p.phase == Phase::Downloading && p.completed > 0 {
                    written.push(p.completed);
                    assert_eq!(other.remove(TEXT), Err(Error::Busy));
                    assert_eq!(other.status(TEXT).unwrap(), Status::Busy);
                    cancel.cancel();
                }
            },
            |_| ready(Ok(reply(200, TAG, None, &DATA[..4]))),
        )
        .await;
    assert_eq!(result, Err(Error::Cancelled));
    assert_eq!(written, vec![4]);
    let reopened = f.reopen().unwrap();
    assert_eq!(reopened.status(TEXT).unwrap(), Status::Partial { bytes: 4 });
    let range = format!("bytes 4-{}/{}", DATA.len() - 1, DATA.len());
    f.receive(true, reply(206, TAG, Some(&range), &DATA[4..]))
        .await
        .unwrap();
}

#[tokio::test]
async fn request_failure_keeps_resumable_prefix_and_cancel_interrupts_idle_request() {
    let f = Fixture::new();
    f.seed_partial(&DATA[..4]);
    let result = f
        .job(GEMMA)
        .transfer(&mut |_| {}, |_| ready(Err(Error::Network)))
        .await;
    assert_eq!(result, Err(Error::Network));
    let job = f.job(GEMMA);
    let cancel = job.cancellation();
    let result = job
        .transfer(&mut |_| {}, |_| {
            cancel.cancel();
            std::future::pending()
        })
        .await;
    assert_eq!(result, Err(Error::Cancelled));
    assert_eq!(
        f.manager.status(TEXT).unwrap(),
        Status::Partial { bytes: 4 }
    );
}

#[test]
fn startup_cleanup_is_scoped_and_rejects_invalid_resume_records() {
    let f = Fixture::new();
    let paths = f.paths();
    let unrelated = f.root.join("models/unrelated.part");
    fs::write(&unrelated, b"keep").unwrap();
    for tag in ["W/\"invalid\"", "bad", &"a".repeat(400)] {
        f.seed_partial(&DATA[..4]);
        fs::write(&paths.tag, format!("{}\n{tag}", f.manager.list()[0].sha256)).unwrap();
        fs::write(&paths.import, b"abandoned").unwrap();
        f.reopen().unwrap();
        assert!(!paths.part.exists() && !paths.tag.exists() && !paths.import.exists());
    }
    f.seed_partial(&DATA[..4]);
    File::options()
        .write(true)
        .open(&paths.part)
        .unwrap()
        .set_modified(std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(1))
        .unwrap();
    f.reopen().unwrap();
    assert!(!paths.part.exists());
    assert_eq!(fs::read(unrelated).unwrap(), b"keep");
}

#[test]
fn space_and_destination_boundaries() {
    let f = Fixture::new();
    assert_eq!(store::space(&f.root, u64::MAX), Err(Error::NoSpace));
    assert_eq!(store::require_space(3, 4), Err(Error::NoSpace));
    assert_eq!(store::require_space(4, 4), Ok(()));
    for url in [
        "http://huggingface.co/file",
        "https://evil.huggingface.co/file",
        "https://huggingface.co.evil.invalid",
        "https://name:secret@huggingface.co/path",
        "https://huggingface.co:8080/path",
        "https://127.0.0.1/path",
    ] {
        assert_eq!(
            network::destination(&Url::parse(url).unwrap()),
            Err(Error::DestinationDenied)
        );
    }
    network::destination(&Url::parse("https://cas-bridge.xethub.hf.co/download?signed=x").unwrap())
        .unwrap();
}

#[test]
fn prevents_escape_and_aliases() {
    let f = Fixture::new();
    // Joining a verbatim Windows path normalizes parent components before the call.
    let mut traversal = f.root.as_os_str().to_owned();
    let slash = std::path::MAIN_SEPARATOR;
    traversal.push(format!("{slash}models{slash}.."));
    assert!(matches!(
        ModelManager::open(Path::new(&traversal)),
        Err(Error::UnsafePath)
    ));
    let outside = f.root.join("outside");
    fs::write(&outside, b"private").unwrap();
    let paths = f.paths();
    fs::hard_link(&outside, &paths.part).unwrap();
    assert_eq!(f.manager.discard_partial(TEXT), Err(Error::UnsafePath));
    assert_eq!(fs::read(&outside).unwrap(), b"private");
    #[cfg(unix)]
    {
        fs::remove_file(&paths.part).unwrap();
        std::os::unix::fs::symlink(&outside, &paths.part).unwrap();
        assert_eq!(f.manager.remove(TEXT), Err(Error::UnsafePath));
        let alias = f.root.join("alias");
        std::os::unix::fs::symlink(f.root.join("models"), &alias).unwrap();
        assert!(matches!(ModelManager::open(&alias), Err(Error::UnsafePath)));
        assert!(matches!(
            ApprovedFile::open(&paths.part),
            Err(Error::UnsafePath)
        ));
    }
}

#[tokio::test]
async fn body_read_failure_can_resume_after_process_restart() {
    let f = Fixture::new();
    let chunks = futures_util::stream::iter([
        Ok(DATA[..4].to_vec()),
        Err(std::io::Error::from(std::io::ErrorKind::ConnectionReset)),
    ]);
    let response = Response::builder()
        .status(200)
        .header("etag", TAG)
        .body(reqwest::Body::wrap_stream(chunks))
        .unwrap()
        .into();
    assert_eq!(f.receive(false, response).await, Err(Error::Network));
    let manager = f.reopen().unwrap();
    let range = format!("bytes 4-{}/{}", DATA.len() - 1, DATA.len());
    manager
        .approve_model_download(GEMMA)
        .unwrap()
        .transfer(&mut |_| {}, |r| {
            assert_eq!(r.unwrap().offset, 4);
            ready(Ok(reply(206, TAG, Some(&range), &DATA[4..])))
        })
        .await
        .unwrap();
    assert_eq!(manager.status(TEXT).unwrap(), Status::Ready);
}

#[test]
fn creates_first_install_directory_and_reports_missing() {
    let f = Fixture::new();
    let app = f.root.join("first/launch");
    let manager = ModelManager::open(&app).unwrap();
    assert_eq!(manager.status(TEXT).unwrap(), Status::Missing);
    assert!(app.join("models").is_dir());
}

#[test]
fn outbound_network_allowlist_and_manifest_audit() {
    for blocked in [
        "http://huggingface.co/model.gguf",
        "ftp://huggingface.co/model.gguf",
        "file:///etc/passwd",
        "https://127.0.0.1/model.gguf",
        "https://[::1]/model.gguf",
        "https://localhost/model.gguf",
        "https://169.254.169.254/latest/meta-data/",
        "https://10.0.0.1/model.gguf",
        "https://192.168.1.1/model.gguf",
        "https://evil.huggingface.co/model.gguf",
        "https://huggingface.co.evil.invalid/model.gguf",
        "https://user:secret@huggingface.co/model.gguf",
        "https://huggingface.co:8443/model.gguf",
        "https://huggingface.co/model.gguf#fragment",
    ] {
        assert_eq!(
            network::destination(&Url::parse(blocked).unwrap()),
            Err(Error::DestinationDenied),
            "expected destination denial for {blocked}"
        );
    }

    for allowed in [
        "https://huggingface.co/org/repo/resolve/rev/model.gguf",
        "https://cas-bridge.xethub.hf.co/download?signed=x",
        "https://us.aws.cdn.hf.co/blob",
        "https://us.gcp.cdn.hf.co/blob",
        "https://cdn-lfs-us-1.hf.co/blob",
        "https://cdn-lfs-eu-1.hf.co/blob",
    ] {
        assert_eq!(network::destination(&Url::parse(allowed).unwrap()), Ok(()));
    }

    let mut bad_url: serde_json::Value = serde_json::from_str(PINNED_MANIFEST).unwrap();
    bad_url["files"][0]["url"] = "https://evil.invalid/gemma.gguf".into();
    assert!(matches!(
        Manifest::parse(&bad_url.to_string()),
        Err(Error::InvalidManifest)
    ));

    let mut bad_rev: serde_json::Value = serde_json::from_str(PINNED_MANIFEST).unwrap();
    bad_rev["immutable_revision"] = "main".into();
    assert!(matches!(
        Manifest::parse(&bad_rev.to_string()),
        Err(Error::InvalidManifest)
    ));
}

#[test]
fn approved_file_rejects_traversal_directories_and_links() {
    let f = Fixture::new();
    assert!(matches!(
        ApprovedFile::open(Path::new("relative.gguf")),
        Err(Error::UnsafePath)
    ));
    // Construct without PathBuf::join, which normalizes `..` onto Windows `\\?\` verbatim roots.
    let sep = std::path::MAIN_SEPARATOR;
    let traversal = PathBuf::from(format!(
        "{}{sep}models{sep}..{sep}selected.gguf",
        f.root.display()
    ));
    assert_eq!(
        ApprovedFile::open(&traversal).err(),
        Some(Error::UnsafePath),
        "expected UnsafePath for {}",
        traversal.display()
    );
    assert!(matches!(
        ApprovedFile::open(&f.root.join("models")),
        Err(Error::UnsafePath)
    ));
    assert!(matches!(
        ApprovedFile::open(&f.root.join("missing.gguf")),
        Err(Error::Missing)
    ));
}

#[test]
fn removal_deletes_all_artifact_files_and_canary_errors_never_leak() {
    let f = Fixture::new();
    let canary_secret = "CANARY_MODEL_SECRET_5544";
    f.import(TEXT, DATA).unwrap();
    f.seed_partial(&DATA[..4]);
    let paths = f.paths();
    fs::write(&paths.import, canary_secret.as_bytes()).unwrap();
    f.manager.remove(TEXT).unwrap();
    assert!(!paths.active.exists());
    assert!(!paths.part.exists());
    assert!(!paths.tag.exists());
    assert!(!paths.import.exists());
    assert_eq!(f.manager.status(TEXT).unwrap(), Status::Missing);

    let err = ApprovedFile::open(&f.root.join(canary_secret))
        .err()
        .unwrap();
    assert!(!format!("{err} {err:?}").contains(canary_secret));
}

#[test]
fn catalog_resolves_only_exact_pinned_ids_and_keeps_gemma_first() {
    let f = Fixture::new();
    let manager = ModelManager::open(&f.root).unwrap();
    let ids: Vec<_> = manager
        .catalog()
        .iter()
        .map(|m| m.model_id.as_str())
        .collect();
    assert_eq!(ids, [GEMMA, QWEN, PHI]);
    assert_eq!(manager.manifest().model_id, GEMMA);
    assert_eq!(manager.list().len(), 2);
    assert_eq!(
        manager.model(GEMMA).unwrap().text().name,
        "gemma-4-E2B_q4_0-it.gguf"
    );
    assert_eq!(manager.model(QWEN).unwrap().text().bytes, 1_117_320_736);
    assert_eq!(manager.model(PHI).unwrap().text().bytes, 2_393_231_072);
    for id in [QWEN, PHI] {
        let model = manager.model(id).unwrap();
        assert_eq!(model.qualification_status.as_deref(), Some("unqualified"));
        assert_eq!(model.text().role, TEXT);
    }
    for bad in [
        "",
        "qwen/Qwen2.5-1.5B-Instruct-GGUF",
        "../gemma-4-E2B_q4_0-it.gguf",
        "https://huggingface.co/Qwen/model",
        "Qwen/Qwen2.5-1.5B-Instruct-GGUF ",
    ] {
        assert_eq!(manager.model(bad).err(), Some(Error::UnknownModel));
        assert_eq!(
            manager.approve_model_download(bad).err(),
            Some(Error::UnknownModel)
        );
        assert_eq!(manager.model_status(bad), Err(Error::UnknownModel));
        assert_eq!(manager.lease_model(bad).err(), Some(Error::UnknownModel));
        assert_eq!(manager.remove_model(bad), Err(Error::UnknownModel));
    }
}

#[test]
fn catalog_rejects_duplicate_ids_aliased_files_traversal_and_unpinned_urls() {
    let catalog: serde_json::Value = serde_json::from_str(catalog::PINNED_CATALOG).unwrap();
    for (field, value) in [
        ("/schema_version", serde_json::json!(2)),
        ("/models/0/files/0/role", "projector".into()),
        ("/models/0/files/0/bytes", 0.into()),
        ("/models/0/files/0/sha256", "bad".into()),
        (
            "/models/0/candidate_capabilities/template_sha256",
            "bad".into(),
        ),
        (
            "/models/0/candidate_capabilities/supports_system_role",
            serde_json::Value::Null,
        ),
        ("/models/0/files/0/url", "https://evil.invalid/file".into()),
    ] {
        let mut bad = catalog.clone();
        *bad.pointer_mut(field).unwrap() = value;
        assert_eq!(
            catalog::parse(PINNED_MANIFEST, &bad.to_string()).err(),
            Some(Error::InvalidManifest)
        );
    }
    for (id, name) in [
        (PHI, "other.gguf"),
        ("owner/..", "other.gguf"),
        (QWEN, "../escape.gguf"),
        (QWEN, "GEMMA-4-E2B_Q4_0-IT.gguf"),
    ] {
        let mut bad = catalog.clone();
        let record = &mut bad["models"][0];
        let revision = record["immutable_revision"].as_str().unwrap().to_owned();
        record["model_id"] = id.into();
        record["files"][0]["name"] = name.into();
        record["files"][0]["url"] =
            format!("https://huggingface.co/{id}/resolve/{revision}/{name}").into();
        assert_eq!(
            catalog::parse(PINNED_MANIFEST, &bad.to_string()).err(),
            Some(Error::InvalidManifest)
        );
    }
}

#[tokio::test]
async fn pending_model_job_is_exclusive_and_cancellation_is_scoped_to_one_attempt() {
    let f = Fixture::new();
    let job = f.job(QWEN);
    let other = f.reopen().unwrap();
    assert_eq!(other.model_status(QWEN), Ok(Status::Busy));
    assert_eq!(other.remove_model(QWEN), Err(Error::Busy));
    for id in [QWEN, PHI, GEMMA] {
        assert_eq!(other.approve_model_download(id).err(), Some(Error::Busy));
    }
    let cancel = job.cancellation();
    cancel.cancel();
    assert_eq!(
        job.download(|_| panic!("cancelled before dispatch")).await,
        Err(Error::Cancelled)
    );
    let retry = f.job(QWEN);
    cancel.cancel();
    retry
        .transfer(&mut |_| {}, |_| ready(Ok(reply(200, TAG, None, DATA))))
        .await
        .unwrap();
    assert_eq!(other.model_status(QWEN), Ok(Status::Ready));
    assert_eq!(other.model_status(PHI), Ok(Status::Missing));
    assert_eq!(other.status(TEXT), Ok(Status::Missing));
}

#[tokio::test]
async fn optional_download_resumes_after_restart_and_checks_digest_before_promotion() {
    let f = Fixture::new();
    f.import(TEXT, DATA).unwrap();
    let job = f.job(PHI);
    let cancel = job.cancellation();
    let result = job
        .transfer(
            &mut |p| {
                if p.phase == Phase::Downloading && p.completed == 4 {
                    cancel.cancel();
                }
            },
            |_| ready(Ok(reply(200, TAG, None, &DATA[..4]))),
        )
        .await;
    assert_eq!(result, Err(Error::Cancelled));
    let manager = f.reopen().unwrap();
    assert_eq!(manager.model_status(PHI), Ok(Status::Partial { bytes: 4 }));
    let range = format!("bytes 4-{}/{}", DATA.len() - 1, DATA.len());
    let mut events = Vec::new();
    manager
        .approve_model_download(PHI)
        .unwrap()
        .transfer(&mut |p| events.push((p.phase, p.completed)), |resume| {
            assert_eq!(resume.unwrap().offset, 4);
            ready(Ok(reply(206, TAG, Some(&range), &DATA[4..])))
        })
        .await
        .unwrap();
    assert_eq!(events[0], (Phase::Downloading, 4));
    assert_eq!(events.last(), Some(&(Phase::Verifying, DATA.len() as u64)));
    let lease = manager.lease_model(PHI).unwrap();
    assert_eq!(fs::read(lease.path()).unwrap(), DATA);
    assert_eq!(f.manager.remove_model(PHI), Err(Error::Busy));
    assert_eq!(
        f.manager.approve_model_download(PHI).err(),
        Some(Error::Busy)
    );
    drop(lease);
    manager.remove_model(PHI).unwrap();
    for (bytes, expected) in [
        (vec![0; DATA.len()], Error::DigestMismatch),
        (vec![0; DATA.len() + 1], Error::SizeMismatch),
    ] {
        let result = f
            .job(PHI)
            .transfer(&mut |_| {}, |_| ready(Ok(reply(200, TAG, None, &bytes))))
            .await;
        assert_eq!(result, Err(expected));
        assert_eq!(manager.model_status(PHI), Ok(Status::Missing));
    }
    assert_eq!(manager.model_status(GEMMA), Ok(Status::Ready));
}

#[test]
fn offline_model_import_reports_pinned_id_and_preserves_legacy_leases() {
    let f = Fixture::new();
    f.import(TEXT, DATA).unwrap();
    let lease = f.manager.lease(TEXT).unwrap();
    let manager = f.reopen().unwrap();
    assert_eq!(manager.lease_model(GEMMA).unwrap().path(), lease.path());
    assert_eq!(manager.remove_model(GEMMA), Err(Error::Busy));
    let selected = f.root.join("optional.gguf");
    fs::write(&selected, DATA).unwrap();
    let mut events = Vec::new();
    manager
        .import_model(
            QWEN,
            ApprovedFile::open(&selected).unwrap(),
            &Cancellation::default(),
            |event| events.push(serde_json::to_value(event).unwrap()),
        )
        .unwrap();
    assert_eq!(events[0]["phase"], "importing");
    assert_eq!(
        events.last().unwrap(),
        &serde_json::json!({
            "model_id": QWEN,
            "role": "text",
            "phase": "verifying",
            "completed": DATA.len(),
            "total": DATA.len()
        })
    );
    let active = manager.lease_model(QWEN).unwrap().path().to_owned();
    fs::write(active, vec![0; DATA.len()]).unwrap();
    let reopened = f.reopen().unwrap();
    assert_eq!(reopened.has_model_file(QWEN), Ok(true));
    assert_eq!(reopened.model_status(QWEN), Ok(Status::Corrupt));
    assert_eq!(
        reopened.lease_model(QWEN).err(),
        Some(Error::DigestMismatch)
    );
    assert_eq!(reopened.status(TEXT), Ok(Status::Ready));
}

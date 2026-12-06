//! [INPUT]: Temporary app-data roots, synthetic GGUF bytes and in-memory HTTP responses.
//! [OUTPUT]: Isolated manager lifecycle, filesystem and HTTP protocol cases.
//! [POS]: Private crate tests. Production embeds only the pinned manifest.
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

struct Fixture {
    _dir: tempfile::TempDir,
    root: PathBuf,
    manager: ModelManager,
    manifest: String,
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
        let manager = ModelManager::from_manifest(&root, &manifest).unwrap();
        Self {
            _dir: dir,
            root,
            manager,
            manifest,
        }
    }

    fn reopen(&self) -> Result<ModelManager> {
        ModelManager::from_manifest(&self.root, &self.manifest)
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
        let (spec, paths) = self.manager.entry(TEXT);
        fs::write(&paths.part, prefix).unwrap();
        fs::write(&paths.tag, format!("{}\n{TAG}", spec.sha256)).unwrap();
    }

    async fn receive(&self, expect_resume: bool, response: reqwest::Response) -> Result<()> {
        self.manager
            .transfer(
                DownloadGrant::host_approved(TEXT),
                &Cancellation::default(),
                &mut |_| {},
                |r| {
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
                },
            )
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
    fs::write(f.manager.entry(TEXT).1.active, vec![0; DATA.len()]).unwrap();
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
    let cancel = Cancellation::default();
    let mut written = Vec::new();
    let result = f
        .manager
        .transfer(
            DownloadGrant::host_approved(TEXT),
            &cancel,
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
        .manager
        .transfer(
            DownloadGrant::host_approved(TEXT),
            &Cancellation::default(),
            &mut |_| {},
            |_| ready(Err(Error::Network)),
        )
        .await;
    assert_eq!(result, Err(Error::Network));
    let cancel = Cancellation::default();
    let result = f
        .manager
        .transfer(
            DownloadGrant::host_approved(TEXT),
            &cancel,
            &mut |_| {},
            |_| {
                cancel.cancel();
                std::future::pending()
            },
        )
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
    let paths = f.manager.entry(TEXT).1;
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
    let paths = f.manager.entry(TEXT).1;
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
        .transfer(
            DownloadGrant::host_approved(TEXT),
            &Cancellation::default(),
            &mut |_| {},
            |r| {
                assert_eq!(r.unwrap().offset, 4);
                ready(Ok(reply(206, TAG, Some(&range), &DATA[4..])))
            },
        )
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
    let paths = f.manager.entry(TEXT).1;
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

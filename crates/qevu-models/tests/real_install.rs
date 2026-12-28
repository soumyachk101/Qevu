//! [INPUT]: Provisioned GGUF for offline import or explicit access to the pinned HTTPS source.
//! [OUTPUT]: Native evidence for interrupted downloads, startup, leased inference and catalog switches.
//! [POS]: Opt-in integration tests for the production manager and private server.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_inference::{
    Backend, ChatRequest, EventKind, Message, Profile, Resources, Role, Runtime, Terminal,
};
use qevu_models::{
    ApprovedFile, ArtifactId, Cancellation, DownloadGrant, Error, ModelManager, Phase, Status,
};
use serde::Deserialize;
use std::{fs::File, path::PathBuf, sync::Arc};
use tempfile::tempdir;

const TEXT: ArtifactId = ArtifactId::Text;
type TestResult = Result<(), Box<dyn std::error::Error>>;

#[derive(Deserialize)]
struct Inputs {
    server: PathBuf,
    model: PathBuf,
}

#[tokio::test]
#[ignore = "requires provisioned native runtime and real GGUF; performs no remote requests"]
async fn offline_import_and_generation() -> TestResult {
    let inputs: Inputs =
        serde_json::from_reader(File::open(std::env::var("QEVU_INFERENCE_INPUTS")?)?)?;
    let dir = tempdir()?;
    let root = dir.path().canonicalize()?;
    let manager = ModelManager::open(&root)?;
    manager.import(
        TEXT,
        ApprovedFile::open(&inputs.model)?,
        &Cancellation::default(),
        |_| {},
    )?;
    drop(manager);
    let manager = Arc::new(ModelManager::open(&root)?);
    let resources = Resources::installed(
        inputs.server.parent().ok_or("missing runtime directory")?,
        manager.clone(),
        &manager.manifest().model_id,
    )?;
    let mut runtime = Runtime::new(resources);
    runtime.start(Profile::Text4096(Backend::Cpu)).await?;
    assert_eq!(manager.remove(TEXT), Err(Error::Busy));
    assert_visible_reply(&mut runtime).await?;
    runtime.stop()?;
    manager.remove(TEXT)?;
    assert_eq!(manager.status(TEXT)?, Status::Missing);
    Ok(())
}

#[tokio::test]
#[ignore = "requires the pinned Qwen and Phi files in QEVU_OPTIONAL_GGUF_DIR, no network"]
async fn offline_optional_model_switch() -> TestResult {
    let inputs: Inputs =
        serde_json::from_reader(File::open(std::env::var("QEVU_INFERENCE_INPUTS")?)?)?;
    let source = PathBuf::from(std::env::var("QEVU_OPTIONAL_GGUF_DIR")?).canonicalize()?;
    let dir = tempdir()?;
    let manager = Arc::new(ModelManager::open(&dir.path().canonicalize()?)?);
    let qwen = "Qwen/Qwen2.5-1.5B-Instruct-GGUF";
    let phi = "microsoft/Phi-3-mini-4k-instruct-gguf";
    for id in [qwen, phi] {
        let file = source.join(&manager.model(id)?.text().name);
        manager.import_model(
            id,
            ApprovedFile::open(&file)?,
            &Cancellation::default(),
            |_| {},
        )?;
    }
    let resources = Resources::installed(
        inputs.server.parent().ok_or("missing runtime directory")?,
        manager.clone(),
        qwen,
    )?;
    let mut runtime = Runtime::new(resources);
    runtime.start(Profile::Text4096(Backend::Cpu)).await?;
    assert_visible_reply(&mut runtime).await?;
    runtime.switch_model(phi).await?;
    assert_eq!(runtime.model_id(), phi);
    manager.remove_model(qwen)?;
    assert_eq!(manager.remove_model(phi), Err(Error::Busy));
    assert_visible_reply(&mut runtime).await?;
    runtime.stop()?;
    manager.remove_model(phi)?;
    Ok(())
}

async fn assert_visible_reply(runtime: &mut Runtime) -> TestResult {
    let mut generation = runtime.generate(ChatRequest {
        messages: vec![Message {
            role: Role::User,
            content: "Name the planet called the Red Planet.".into(),
        }],
        max_tokens: 48,
    })?;
    let mut visible = false;
    loop {
        match generation
            .next()
            .await
            .ok_or("missing terminal event")?
            .kind
        {
            EventKind::Delta(text) => visible |= !text.trim().is_empty(),
            EventKind::Terminal(Terminal::Completed(usage)) => {
                assert!(visible && usage.prompt_tokens > 0 && usage.completion_tokens > 0);
                break;
            }
            EventKind::Terminal(_) => return Err("inference stopped early".into()),
        }
    }
    Ok(())
}

#[tokio::test]
#[ignore = "downloads the official model over HTTPS; requires explicit network opt-in"]
async fn real_interrupted_https_resume() -> TestResult {
    assert_eq!(
        std::env::var("QEVU_TEST_MODEL_DOWNLOAD").as_deref(),
        Ok("1")
    );
    let dir = tempdir()?;
    let root = dir.path().canonicalize()?;
    let manager = ModelManager::open(&root)?;
    let cancel = Cancellation::default();
    let outcome = manager
        .download(DownloadGrant::host_approved(TEXT), &cancel, |p| {
            if p.phase == Phase::Downloading && p.completed >= 1_048_576 {
                cancel.cancel();
            }
        })
        .await;
    assert_eq!(outcome, Err(Error::Cancelled));
    drop(manager);
    let manager = ModelManager::open(&root)?;
    let Status::Partial { bytes } = manager.status(TEXT)? else {
        return Err("missing persisted prefix".into());
    };
    let mut first = None;
    manager
        .download(
            DownloadGrant::host_approved(TEXT),
            &Cancellation::default(),
            |p| {
                if p.phase == Phase::Downloading {
                    first.get_or_insert(p.completed);
                }
            },
        )
        .await?;
    assert_eq!(first, Some(bytes));
    assert_eq!(manager.status(TEXT)?, Status::Ready);
    Ok(())
}

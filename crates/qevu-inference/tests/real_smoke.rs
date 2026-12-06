//! [INPUT]: Operator-selected qualification inputs.json and a qualified backend.
//! [OUTPUT]: Opt-in offline lifecycle and near-limit prompt budget smoke tests.
//! [POS]: Exercises only the public host API against the real pinned executable and model.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use qevu_inference::{
    Backend, ChatRequest, Error, EventKind, Message, Profile, Resources, Role, Runtime, Status,
    Terminal,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::Read;
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Inputs {
    server: PathBuf,
    model: PathBuf,
    model_sha256: String,
    runtime_revision: String,
}

fn inputs() -> Result<Resources, Error> {
    let manifest = std::env::var_os("QEVU_INFERENCE_INPUTS").ok_or(Error::Resource)?;
    let file = File::open(manifest).map_err(|_| Error::Resource)?;
    if file.metadata().map_err(|_| Error::Resource)?.len() > 16384 {
        return Err(Error::Limit);
    }
    let inputs: Inputs = serde_json::from_reader(file.take(16385)).map_err(|_| Error::Resource)?;
    let expected = "fa401b55b07ee70a54c6dae3903c783a6e65064312529ea57175cb5f8dec6634";
    if inputs.model_sha256 != expected
        || inputs.runtime_revision != "b1b770d90d94cad9e9ea5b993bdbc383a522fb28"
    {
        return Err(Error::Identity);
    }
    let mut file = File::open(&inputs.model).map_err(|_| Error::Resource)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 1024 * 1024];
    loop {
        let size = file.read(&mut buffer).map_err(|_| Error::Resource)?;
        if size == 0 {
            break;
        }
        hash.update(&buffer[..size]);
    }
    if hex::encode(hash.finalize()) != expected {
        return Err(Error::Identity);
    }
    Resources::new(
        inputs.server.parent().ok_or(Error::Resource)?,
        &inputs.model,
    )
}

fn request(text: &str, max_tokens: u16) -> ChatRequest {
    ChatRequest {
        messages: vec![Message {
            role: Role::User,
            content: text.into(),
        }],
        max_tokens,
    }
}

fn profile() -> Result<Profile, Error> {
    let backend = match std::env::var("QEVU_INFERENCE_BACKEND").as_deref() {
        Ok("metal") => Backend::Metal,
        Ok("cpu") | Err(std::env::VarError::NotPresent) => Backend::Cpu,
        _ => return Err(Error::Unsupported),
    };
    Ok(Profile::Text4096(backend))
}

#[tokio::test]
#[ignore = "requires verified local qualification inputs and supported hardware"]
async fn real_inference_lifecycle() -> Result<(), Error> {
    let profile = profile()?;
    let mut runtime = Runtime::new(inputs()?);
    runtime.start(profile).await?;
    runtime.health().await?;
    let mut interrupted =
        runtime.generate(request("List one hundred different colors in order.", 256))?;
    assert!(matches!(
        runtime.generate(request("Name a color.", 16)),
        Err(Error::Busy)
    ));
    assert!(matches!(
        interrupted.next().await.map(|e| e.kind),
        Some(EventKind::Delta(_))
    ));
    runtime.cancel(interrupted.id()).await?;
    assert!(matches!(
        interrupted.next().await.map(|e| e.kind),
        Some(EventKind::Terminal(Terminal::Cancelled))
    ));
    let mut stream = runtime.generate(request("Which planet is called the Red Planet?", 64))?;
    assert_ne!(stream.id(), interrupted.id());
    assert_eq!(runtime.cancel(interrupted.id()).await, Err(Error::Stale));
    let mut visible = false;
    loop {
        let event = stream.next().await.ok_or(Error::Protocol)?;
        assert_eq!(event.generation, stream.id());
        match event.kind {
            EventKind::Delta(text) => visible |= !text.trim().is_empty(),
            EventKind::Terminal(Terminal::Completed(usage)) => {
                assert!(visible && usage.prompt_tokens > 0 && usage.completion_tokens > 0);
                break;
            }
            EventKind::Terminal(Terminal::Failed(error)) => return Err(error),
            EventKind::Terminal(Terminal::Cancelled) => return Err(Error::Protocol),
        }
    }
    assert!(stream.next().await.is_none());
    runtime.restart(profile).await?;
    runtime.health().await?;
    runtime.stop()?;
    assert_eq!(runtime.status(), Status::Stopped);
    Ok(())
}

#[tokio::test]
#[ignore = "requires verified local qualification inputs and supported hardware"]
async fn near_limit_budget_agrees_with_real_generation() -> Result<(), Error> {
    let mut runtime = Runtime::new(inputs()?);
    runtime.start(profile()?).await?;
    let chat = ChatRequest {
        messages: vec![
            Message {
                role: Role::System,
                content: "Answer briefly.".into(),
            },
            Message {
                role: Role::User,
                content: " blue".repeat(600),
            },
            Message {
                role: Role::Assistant,
                content: "Blue.".into(),
            },
            Message {
                role: Role::User,
                content: format!("{}\nName the repeated color.", " red".repeat(3800)),
            },
        ],
        max_tokens: 32,
    };
    let (prepared, budget) = runtime.prepare_turn(chat).await?;
    assert_eq!(budget.omitted_turns, 1);
    assert_eq!(budget.context_tokens, 4096);
    assert_eq!(budget.output_reserve, 32);
    assert!(budget.prompt_tokens >= 3750);
    assert!(budget.prompt_tokens + budget.output_reserve + budget.safety_margin <= 4096);

    let mut stream = runtime.generate(prepared)?;
    loop {
        match stream.next().await.ok_or(Error::Protocol)?.kind {
            EventKind::Delta(_) => continue,
            EventKind::Terminal(Terminal::Completed(usage)) => {
                assert_eq!(usage.prompt_tokens, budget.prompt_tokens);
                break;
            }
            EventKind::Terminal(Terminal::Failed(error)) => return Err(error),
            EventKind::Terminal(Terminal::Cancelled) => return Err(Error::Protocol),
        }
    }
    assert!(matches!(
        runtime
            .prepare_turn(request(&" red".repeat(4200), 32))
            .await,
        Err(Error::Context)
    ));
    runtime.stop()
}

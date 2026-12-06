//! [INPUT]: Child-reported port, session credentials, typed messages and an output limit.
//! [OUTPUT]: Authenticated readiness, rendered prompt token counts and bounded OpenAI chat deltas with terminal usage.
//! [POS]: Connects directly to IPv4 loopback. The native caller cannot specify a route.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::budget::{TurnBudget, CONTEXT_TOKENS};
use crate::process::Process;
use crate::stream::Decoder;
use crate::{ChatRequest, Completion, Error};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::client::conn::http1;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::net::Ipv4Addr;
use std::path::Path;
use std::sync::Arc;
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

const MAX_BODY: usize = 1024 * 1024;
const REVISION: &str = "b1b770d90d94cad9e9ea5b993bdbc383a522fb28";
const TEMPLATE_SHA: &str = "603a42db292c25278e9b23d94c7abbe77453f13e26a053c43c5c2f900b4136f7";

pub(crate) struct Session {
    pub port: u16,
    pub key: String,
    pub alias: String,
    pub process: Arc<Process>,
}

struct Connection(JoinHandle<()>);

impl Drop for Connection {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct Reply {
    response: Response<Incoming>,
    _connection: Connection,
}

impl Session {
    async fn open(
        &self,
        path: &'static str,
        body: Option<Value>,
        auth: bool,
    ) -> Result<Reply, Error> {
        self.process.alive()?;
        let socket = TcpStream::connect((Ipv4Addr::LOCALHOST, self.port))
            .await
            .map_err(|_| Error::Transport)?;
        // Check after connect so a recycled port cannot receive the bearer or prompt.
        self.process.alive()?;
        let (mut send, driver) = http1::Builder::new()
            .max_headers(48)
            .max_buf_size(32768)
            .handshake(TokioIo::new(socket))
            .await
            .map_err(|_| Error::Transport)?;
        let connection = Connection(tokio::spawn(async move {
            let _ = driver.await;
        }));
        let mut request = Request::builder()
            .uri(path)
            .method(if body.is_some() {
                Method::POST
            } else {
                Method::GET
            })
            .header("Host", format!("127.0.0.1:{}", self.port))
            .header("Connection", "close");
        if auth {
            request = request.header("Authorization", format!("Bearer {}", self.key));
        }
        let bytes = match body {
            Some(value) => {
                request = request.header("Content-Type", "application/json");
                serde_json::to_vec(&value).map_err(|_| Error::Protocol)?
            }
            None => Vec::new(),
        };
        let request = request
            .body(Full::new(Bytes::from(bytes)))
            .map_err(|_| Error::Protocol)?;
        let response = send
            .send_request(request)
            .await
            .map_err(|_| Error::Transport)?;
        Ok(Reply {
            response,
            _connection: connection,
        })
    }

    async fn json(&self, path: &'static str, body: Option<Value>) -> Result<Value, Error> {
        let mut reply = self.open(path, body, true).await?;
        if reply.response.status() != StatusCode::OK {
            return Err(Error::Rejected);
        }
        let mut bytes = Vec::new();
        while let Some(frame) = reply.response.body_mut().frame().await {
            if let Ok(data) = frame.map_err(|_| Error::Transport)?.into_data() {
                if data.len() > MAX_BODY - bytes.len() {
                    return Err(Error::Limit);
                }
                bytes.extend_from_slice(&data);
            }
        }
        serde_json::from_slice(&bytes).map_err(|_| Error::Protocol)
    }

    pub(crate) async fn identity(&self, model: &Path) -> Result<(), Error> {
        let denial = self
            .open("/tokenize", Some(json!({"content":"probe"})), false)
            .await?;
        if denial.response.status() != StatusCode::UNAUTHORIZED {
            return Err(Error::Authentication);
        }
        drop(denial);
        let props = self.json("/props", None).await?;
        let commit = props["build_info"]
            .as_str()
            .and_then(|s| s.strip_prefix("b12359-"))
            .unwrap_or("");
        let template = props["chat_template"].as_str().ok_or(Error::Identity)?;
        if commit.len() < 9
            || !REVISION.starts_with(commit)
            || props["model_alias"].as_str() != Some(self.alias.as_str())
            || props["model_path"].as_str().map(Path::new) != Some(model)
            || props["total_slots"] != 1
            || props["default_generation_settings"]["n_ctx"] != CONTEXT_TOKENS
            || props["ui"] != false
            || props["cors_proxy_enabled"] != false
            || hex::encode(Sha256::digest(template.as_bytes())) != TEMPLATE_SHA
        {
            return Err(Error::Identity);
        }
        self.health().await
    }

    pub(crate) async fn health(&self) -> Result<(), Error> {
        if self.json("/health", None).await?["status"] == "ok" {
            Ok(())
        } else {
            Err(Error::Protocol)
        }
    }

    pub(crate) fn chat(&self, messages: impl serde::Serialize) -> Value {
        json!({"model":self.alias, "messages":messages,
            "chat_template_kwargs":{"enable_thinking":false}})
    }

    pub(crate) async fn prompt_tokens(&self, chat: &Value) -> Result<u32, Error> {
        let rendered = self.json("/apply-template", Some(chat.clone())).await?;
        let prompt = rendered["prompt"].as_str().ok_or(Error::Protocol)?;
        let tokenized = self
            .json(
                "/tokenize",
                Some(json!({
                    "content":prompt, "add_special":true, "parse_special":true
                })),
            )
            .await?;
        let tokens = tokenized["tokens"].as_array().ok_or(Error::Protocol)?;
        if tokens.is_empty() || tokens.iter().any(|v| v.as_u64().is_none()) {
            return Err(Error::Protocol);
        }
        u32::try_from(tokens.len()).map_err(|_| Error::Limit)
    }

    pub(crate) async fn generate(
        &self,
        request: ChatRequest,
        tx: mpsc::Sender<String>,
    ) -> Result<Completion, Error> {
        let mut chat = self.chat(&request.messages);
        let prompt_tokens = self.prompt_tokens(&chat).await?;
        TurnBudget::measured(prompt_tokens, request.max_tokens, 0)?;
        chat["stream"] = json!(true);
        chat["stream_options"] = json!({"include_usage":true});
        chat["temperature"] = json!(0);
        chat["max_tokens"] = json!(request.max_tokens);
        let mut reply = self.open("/v1/chat/completions", Some(chat), true).await?;
        if reply.response.status() != StatusCode::OK {
            return Err(Error::Rejected);
        }
        let kind = reply
            .response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(';').next())
            .map(str::trim);
        if kind != Some("text/event-stream") {
            return Err(Error::Protocol);
        }
        let mut parser = Decoder::new(prompt_tokens, request.max_tokens);
        while let Some(frame) = reply.response.body_mut().frame().await {
            if let Ok(bytes) = frame.map_err(|_| Error::Transport)?.into_data() {
                for delta in parser.feed(&bytes)? {
                    tx.send(delta).await.map_err(|_| Error::Disconnected)?;
                }
            }
        }
        parser.finish()
    }
}

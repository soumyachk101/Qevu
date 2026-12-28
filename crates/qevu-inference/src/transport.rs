//! [INPUT]: Child-reported port, credentials, leased GGUF files and selected chat metadata.
//! [OUTPUT]: Authenticated readiness, rendered prompt token counts and bounded OpenAI chat deltas with terminal usage.
//! [POS]: Connects directly to IPv4 loopback. The native caller cannot specify a route.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::budget::TurnBudget;
use crate::media::PreparedImage;
use crate::process::Process;
use crate::resources::{ChatModel, Files};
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

pub(crate) struct Session {
    pub port: u16,
    pub key: String,
    pub alias: String,
    // Drop the child before unlocking the files it mapped.
    pub process: Arc<Process>,
    pub files: Arc<Files>,
    pub chat_model: ChatModel,
    pub vision_supported: bool,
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

    pub(crate) async fn identity(&mut self) -> Result<(), Error> {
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
        if commit.len() < 9
            || !REVISION.starts_with(commit)
            || props["model_alias"].as_str() != Some(self.alias.as_str())
            || props["model_path"].as_str().map(Path::new) != Some(self.files.model.as_path())
            || props["total_slots"] != 1
            || props["default_generation_settings"]["n_ctx"] != self.chat_model.context
            || props["ui"] != false
            || props["cors_proxy_enabled"] != false
        {
            return Err(Error::Identity);
        }
        let template = props["chat_template"]
            .as_str()
            .ok_or(Error::TemplateMismatch)?;
        if hex::encode(Sha256::digest(template.as_bytes())) != self.chat_model.template_sha {
            return Err(Error::TemplateMismatch);
        }
        self.vision_supported =
            self.files.projector.is_some() && props["modalities"]["vision"] == json!(true);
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
        chat_payload(&self.chat_model, &self.alias, messages)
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

    pub(crate) async fn generate_with_images(
        &self,
        request: ChatRequest,
        images: Vec<PreparedImage>,
        tx: mpsc::Sender<String>,
    ) -> Result<Completion, Error> {
        let mut chat = build_chat_payload(
            &self.chat_model,
            &self.alias,
            &request,
            &images,
            self.vision_supported,
        )?;
        let prompt_tokens = self.prompt_tokens(&chat).await?;
        TurnBudget::measured(
            self.chat_model.context,
            prompt_tokens,
            request.max_tokens,
            0,
        )?;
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

fn chat_payload(model: &ChatModel, alias: &str, messages: impl serde::Serialize) -> Value {
    let mut chat = json!({"model": alias, "messages": messages});
    if model.gemma {
        chat["chat_template_kwargs"] = json!({"enable_thinking": false});
    }
    chat
}

fn build_chat_payload(
    model: &ChatModel,
    alias: &str,
    request: &ChatRequest,
    images: &[PreparedImage],
    vision_supported: bool,
) -> Result<Value, Error> {
    model.check_messages(&request.messages)?;
    if !images.is_empty() && (!vision_supported || !model.gemma) {
        return Err(Error::Unsupported);
    }
    let messages = if images.is_empty() {
        serde_json::to_value(&request.messages).map_err(|_| Error::Protocol)?
    } else {
        let mut serialized: Vec<Value> = request
            .messages
            .iter()
            .map(|m| json!({ "role": m.role, "content": m.content }))
            .collect();
        let Some(last) = serialized.last_mut() else {
            return Err(Error::InvalidRequest);
        };
        let text = last["content"].as_str().unwrap_or_default().to_owned();
        let mut parts = vec![json!({ "type": "text", "text": text })];
        for image in images {
            parts.push(json!({
                "type": "image_url",
                "image_url": { "url": image.data_url }
            }));
        }
        last["content"] = Value::Array(parts);
        Value::Array(serialized)
    };
    Ok(chat_payload(model, alias, messages))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::budget::CONTEXT_TOKENS;
    use crate::process::tests::spawn_sleeping_child;
    use crate::selection::tests::{installed, PHI, QWEN};
    use crate::{Message, Resources, Role};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    const VALID_TEMPLATE: &str = "fixture-chat-template";

    fn valid_template_sha() -> String {
        hex::encode(Sha256::digest(VALID_TEMPLATE.as_bytes()))
    }

    async fn read_http_request(stream: &mut TcpStream) -> (String, Vec<(String, String)>, String) {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            let n = stream.read(&mut tmp).await.unwrap();
            assert!(n > 0, "unexpected EOF reading HTTP headers");
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let header_str = std::str::from_utf8(&buf[..header_end]).unwrap();
        let mut lines = header_str.split("\r\n");
        let request_line = lines.next().unwrap().to_owned();
        let mut headers = Vec::new();
        let mut content_length = 0usize;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                let key = k.trim().to_ascii_lowercase();
                let val = v.trim().to_owned();
                if key == "content-length" {
                    content_length = val.parse().unwrap();
                }
                headers.push((key, val));
            }
        }
        while buf.len() < header_end + content_length {
            let n = stream.read(&mut tmp).await.unwrap();
            assert!(n > 0, "unexpected EOF reading HTTP body");
            buf.extend_from_slice(&tmp[..n]);
        }
        let body =
            String::from_utf8(buf[header_end..header_end + content_length].to_vec()).unwrap();
        (request_line, headers, body)
    }

    async fn write_http_response(
        stream: &mut TcpStream,
        status: &str,
        content_type: &str,
        body: &str,
    ) {
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(response.as_bytes()).await.unwrap();
        stream.shutdown().await.unwrap();
    }

    fn props_json(alias: &str, model: &Path, template: &str, ui: bool, cors: bool) -> Value {
        json!({
            "build_info": format!("b12359-{}", &REVISION[..9]),
            "model_alias": alias,
            "model_path": model.to_string_lossy(),
            "total_slots": 1,
            "default_generation_settings": { "n_ctx": CONTEXT_TOKENS },
            "ui": ui,
            "cors_proxy_enabled": cors,
            "chat_template": template,
        })
    }

    #[tokio::test]
    async fn identity_rejects_unauthenticated_server_without_sending_bearer() {
        assert_ne!(valid_template_sha(), "");
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (req_line, headers, _) = read_http_request(&mut socket).await;
            assert!(req_line.starts_with("POST /tokenize "));
            assert!(!headers.iter().any(|(k, _)| k == "authorization"));
            write_http_response(
                &mut socket,
                "200 OK",
                "application/json",
                "{\"tokens\":[1]}",
            )
            .await;
        });

        let mut session = Session {
            port,
            key: "secret-bearer-token".into(),
            alias: "qevu-test".into(),
            process: spawn_sleeping_child(),
            files: Resources::fixture().acquire().unwrap(),
            chat_model: Resources::fixture().chat,
            vision_supported: false,
        };
        let err = session.identity().await.unwrap_err();
        assert_eq!(err, Error::Authentication);
        let _ = session.process.stop();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn identity_rejects_mismatched_props_and_template() {
        let model = Path::new("/tmp/qevu-rt/model.gguf");
        let bad_cases = vec![
            json!({"build_info": "b99999-000000000", "model_alias": "qevu-test", "model_path": "/tmp/model.gguf", "total_slots": 1, "default_generation_settings": {"n_ctx": CONTEXT_TOKENS}, "ui": false, "cors_proxy_enabled": false, "chat_template": VALID_TEMPLATE}),
            props_json("wrong-alias", model, VALID_TEMPLATE, false, false),
            props_json(
                "qevu-test",
                Path::new("/tmp/other.gguf"),
                VALID_TEMPLATE,
                false,
                false,
            ),
            props_json("qevu-test", model, VALID_TEMPLATE, true, false),
            props_json("qevu-test", model, VALID_TEMPLATE, false, true),
            props_json("qevu-test", model, "wrong-template", false, false),
        ];

        for props in bad_cases {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let expected = if props["chat_template"] == "wrong-template" {
                Error::TemplateMismatch
            } else {
                Error::Identity
            };
            let server = tokio::spawn(async move {
                let (mut s1, _) = listener.accept().await.unwrap();
                let _ = read_http_request(&mut s1).await;
                write_http_response(&mut s1, "401 Unauthorized", "application/json", "{}").await;

                let (mut s2, _) = listener.accept().await.unwrap();
                let (req_line, headers, _) = read_http_request(&mut s2).await;
                assert!(req_line.starts_with("GET /props "));
                assert!(headers
                    .iter()
                    .any(|(k, v)| k == "authorization" && v == "Bearer secret-bearer-token"));
                write_http_response(&mut s2, "200 OK", "application/json", &props.to_string())
                    .await;
            });
            let mut session = Session {
                port,
                key: "secret-bearer-token".into(),
                alias: "qevu-test".into(),
                process: spawn_sleeping_child(),
                files: Resources::fixture().acquire().unwrap(),
                chat_model: Resources::fixture().chat,
                vision_supported: false,
            };
            let err = session.identity().await.unwrap_err();
            assert_eq!(err, expected);
            let _ = session.process.stop();
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn authenticated_session_streams_and_blocks_exited_child() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let key = "canary-session-secret-001";
        let expected_auth = format!("Bearer {key}");
        let server = tokio::spawn(async move {
            // 1. /apply-template
            let (mut s1, _) = listener.accept().await.unwrap();
            let (req, h1, _) = read_http_request(&mut s1).await;
            assert!(req.starts_with("POST /apply-template "));
            assert!(h1
                .iter()
                .any(|(k, v)| k == "authorization" && v == &expected_auth));
            write_http_response(&mut s1, "200 OK", "application/json", "{\"prompt\":\"hi\"}").await;

            // 2. /tokenize
            let (mut s2, _) = listener.accept().await.unwrap();
            let (req, h2, _) = read_http_request(&mut s2).await;
            assert!(req.starts_with("POST /tokenize "));
            assert!(h2
                .iter()
                .any(|(k, v)| k == "authorization" && v == &expected_auth));
            write_http_response(
                &mut s2,
                "200 OK",
                "application/json",
                "{\"tokens\":[1,2,3]}",
            )
            .await;

            // 3. /v1/chat/completions
            let (mut s3, _) = listener.accept().await.unwrap();
            let (req, h3, _) = read_http_request(&mut s3).await;
            assert!(req.starts_with("POST /v1/chat/completions "));
            assert!(h3
                .iter()
                .any(|(k, v)| k == "authorization" && v == &expected_auth));
            let sse = concat!(
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":null}]}\n\n",
                "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1,\"total_tokens\":4}}\n\n",
                "data: [DONE]\n\n"
            );
            write_http_response(&mut s3, "200 OK", "text/event-stream; charset=utf-8", sse).await;
        });

        let process = spawn_sleeping_child();
        let session = Session {
            port,
            key: key.into(),
            alias: "qevu-test".into(),
            process: process.clone(),
            files: Resources::fixture().acquire().unwrap(),
            chat_model: Resources::fixture().chat,
            vision_supported: false,
        };
        let (tx, mut rx) = mpsc::channel(8);
        let completion = session
            .generate_with_images(
                ChatRequest {
                    messages: vec![Message {
                        role: crate::Role::User,
                        content: "Hello".into(),
                    }],
                    max_tokens: 16,
                },
                Vec::new(),
                tx,
            )
            .await
            .unwrap();
        assert_eq!(completion.prompt_tokens, 3);
        assert_eq!(completion.completion_tokens, 1);
        assert_eq!(rx.recv().await.as_deref(), Some("ok"));
        server.await.unwrap();

        // Once child exits, Session::open refuses before sending bearer or prompt.
        process.stop().unwrap();
        assert!(matches!(session.health().await, Err(Error::Exited(_))));
    }

    #[tokio::test]
    async fn generate_rejects_tool_calls_and_non_sse_responses() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            for body in [
                ("application/json", "{}"),
                (
                    "text/event-stream",
                    "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{}]},\"finish_reason\":null}]}\n\n",
                ),
            ] {
                let (mut s1, _) = listener.accept().await.unwrap();
                let _ = read_http_request(&mut s1).await;
                write_http_response(&mut s1, "200 OK", "application/json", "{\"prompt\":\"hi\"}").await;

                let (mut s2, _) = listener.accept().await.unwrap();
                let _ = read_http_request(&mut s2).await;
                write_http_response(&mut s2, "200 OK", "application/json", "{\"tokens\":[1,2]}").await;

                let (mut s3, _) = listener.accept().await.unwrap();
                let _ = read_http_request(&mut s3).await;
                write_http_response(&mut s3, "200 OK", body.0, body.1).await;
            }
        });
        let session = Session {
            port,
            key: "k".into(),
            alias: "qevu-test".into(),
            process: spawn_sleeping_child(),
            files: Resources::fixture().acquire().unwrap(),
            chat_model: Resources::fixture().chat,
            vision_supported: false,
        };
        for _ in 0..2 {
            let (tx, _rx) = mpsc::channel(4);
            let err = session
                .generate_with_images(
                    ChatRequest {
                        messages: vec![Message {
                            role: crate::Role::User,
                            content: "hi".into(),
                        }],
                        max_tokens: 16,
                    },
                    Vec::new(),
                    tx,
                )
                .await
                .unwrap_err();
            assert_eq!(err, Error::Protocol);
        }
        let _ = session.process.stop();
        server.await.unwrap();
    }

    #[test]
    fn pinned_templates_share_the_same_preflight_and_generation_payload() {
        let (_dir, qwen) = installed(QWEN);
        let phi = qwen.selected(PHI).unwrap();
        let gemma = Resources::fixture();
        let mut request = ChatRequest {
            messages: vec![Message {
                role: Role::User,
                content: "hello".into(),
            }],
            max_tokens: 8,
        };
        assert_ne!(qwen.chat.template_sha, phi.chat.template_sha);
        assert_ne!(gemma.chat.template_sha, qwen.chat.template_sha);
        for model in [&gemma.chat, &qwen.chat, &phi.chat] {
            let chat = build_chat_payload(model, "alias", &request, &[], false).unwrap();
            assert_eq!(chat, chat_payload(model, "alias", &request.messages));
            assert_eq!(chat["messages"][0]["content"], "hello");
            assert_eq!(model.context, CONTEXT_TOKENS);
            if model.gemma {
                assert_eq!(chat["chat_template_kwargs"]["enable_thinking"], false);
            } else {
                assert!(chat.get("chat_template_kwargs").is_none());
            }
        }
        request.messages.insert(
            0,
            Message {
                role: Role::System,
                content: "system context".into(),
            },
        );
        assert_eq!(
            build_chat_payload(&phi.chat, "alias", &request, &[], false),
            Err(Error::UnsupportedSystemRole)
        );
        let chat = build_chat_payload(&qwen.chat, "alias", &request, &[], false).unwrap();
        assert_eq!(chat["messages"][0]["role"], "system");
    }

    #[test]
    fn multimodal_payload_refuses_when_vision_unsupported_and_serializes_when_supported() {
        let request = ChatRequest {
            messages: vec![crate::Message {
                role: Role::User,
                content: "Describe this image".into(),
            }],
            max_tokens: 128,
        };
        let img = PreparedImage {
            width: 2,
            height: 2,
            data_url: "data:image/png;base64,AAAA".into(),
            preview_width: 2,
            preview_height: 2,
            preview_rgba: vec![0; 16],
        };
        assert_eq!(
            build_chat_payload(
                &Resources::fixture().chat,
                "qevu-test",
                &request,
                std::slice::from_ref(&img),
                false
            ),
            Err(Error::Unsupported)
        );
        let payload = build_chat_payload(
            &Resources::fixture().chat,
            "qevu-test",
            &request,
            &[img],
            true,
        )
        .unwrap();
        assert_eq!(payload["messages"][0]["content"][0]["type"], "text");
        assert_eq!(
            payload["messages"][0]["content"][1]["image_url"]["url"],
            "data:image/png;base64,AAAA"
        );
    }
}

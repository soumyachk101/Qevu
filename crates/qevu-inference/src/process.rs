//! [INPUT]: Trusted native bundle, leased GGUF files, selected context and backend.
//! [OUTPUT]: Reapable child and its OS-assigned IPv4 loopback port.
//! [POS]: The sole process launcher. Diagnostics never cross the crate boundary.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use crate::resources::Files;
use crate::{Backend, Error, Resources};
use std::io::{BufRead, BufReader, Read};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

pub(crate) struct Process {
    child: Mutex<Child>,
}

impl Process {
    pub(crate) fn alive(&self) -> Result<(), Error> {
        match self.child.lock().unwrap().try_wait() {
            Ok(None) => Ok(()),
            Ok(Some(status)) => Err(Error::Exited(status.code())),
            Err(_) => Err(Error::Process),
        }
    }

    pub(crate) fn stop(&self) -> Result<(), Error> {
        let mut child = self.child.lock().unwrap();
        if child.try_wait().map_err(|_| Error::Process)?.is_none() {
            // The child can exit naturally between try_wait and kill.
            if child.kill().is_err() && child.try_wait().map_err(|_| Error::Process)?.is_none() {
                return Err(Error::Process);
            }
        }
        child.wait().map(|_| ()).map_err(|_| Error::Process)
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

fn binding(line: &[u8]) -> Option<Result<u16, Error>> {
    // SRV_INF prints the first 12 characters of server_on_listening.
    let marker = b"srv  server_on_li: listening on ";
    let start = line.windows(marker.len()).position(|part| part == marker)?;
    let port = std::str::from_utf8(&line[start + marker.len()..])
        .ok()
        .and_then(|suffix| suffix.trim_end().strip_prefix("http://127.0.0.1:"))
        .filter(|digits| digits.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|digits| digits.parse::<u16>().ok())
        .filter(|port| *port != 0);
    Some(port.ok_or(Error::Binding))
}

#[derive(Default)]
struct Placement {
    cpu: bool,
    metal: bool,
    other: bool,
    offloaded: u32,
}

impl Placement {
    fn observe(&mut self, line: &[u8]) {
        let Ok(line) = std::str::from_utf8(line) else {
            return;
        };
        if let Some((prefix, size)) = line.split_once(" model buffer size") {
            let size = size
                .trim()
                .strip_prefix('=')
                .and_then(|s| s.split_whitespace().next())
                .and_then(|s| s.parse::<f64>().ok());
            if size.is_some_and(|n| n > 0.0) {
                let device = prefix.split_whitespace().last().unwrap_or("");
                if device.starts_with("MTL") || device.starts_with("Metal") {
                    self.metal = true;
                } else if ["CPU", "AMX", "BLAS"]
                    .iter()
                    .any(|name| device.starts_with(*name))
                {
                    self.cpu = true;
                } else {
                    self.other = true;
                }
            }
        }
        if let Some((_, rest)) = line.split_once("offloaded ") {
            if let Some((count, _)) = rest.split_once('/') {
                if let Ok(count) = count.parse::<u32>() {
                    self.offloaded = count;
                }
            }
        }
    }

    fn matches(&self, backend: Backend) -> bool {
        !self.other
            && match backend {
                Backend::Cpu => self.cpu && !self.metal && self.offloaded == 0,
                Backend::Metal => self.metal && self.offloaded > 0,
            }
    }
}

fn read_port(pipe: impl Read, backend: Backend, tx: oneshot::Sender<Result<u16, Error>>) {
    let mut placement = Placement::default();
    let mut reader = BufReader::new(pipe);
    let mut line = Vec::new();
    let mut tx = Some(tx);
    while tx.is_some() {
        line.clear();
        match (&mut reader).take(65537).read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(n) if n > 65536 => {
                let _ = tx.take().unwrap().send(Err(Error::Protocol));
            }
            Ok(_) => {
                placement.observe(&line);
                if let Some(port) = binding(&line) {
                    let port = port.and_then(|port| {
                        placement
                            .matches(backend)
                            .then_some(port)
                            .ok_or(Error::Identity)
                    });
                    let _ = tx.take().unwrap().send(port);
                }
            }
        }
    }
    drop(tx);
    // Keep draining stderr without retaining prompts, key fragments or model output.
    let _ = std::io::copy(&mut reader, &mut std::io::sink());
}

type BoundPort = oneshot::Receiver<Result<u16, Error>>;

pub(crate) fn build_command(
    resources: &Resources,
    files: &Files,
    backend: Backend,
    key: &str,
    alias: &str,
) -> Result<Command, Error> {
    let mut command = Command::new(&resources.server);
    command
        .current_dir(resources.server.parent().ok_or(Error::Resource)?)
        .env_clear()
        .env("LLAMA_API_KEY", key)
        .arg("--model")
        .arg(&files.model)
        .args([
            "--alias",
            alias,
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--verbosity",
            "4",
            "--offline",
            "--no-ui",
            "--no-agent",
            "--no-ui-mcp-proxy",
        ]);
    if let Some(projector) = &files.projector {
        command.arg("--mmproj").arg(projector);
    } else {
        command.arg("--no-mmproj");
    }
    if resources.chat.gemma {
        command.args(["--reasoning", "off", "--reasoning-format", "deepseek"]);
    }
    command
        .args([
            "--parallel",
            "1",
            "--ctx-size",
            &resources.chat.context.to_string(),
            "--no-context-shift",
            "--jinja",
            "--cache-ram",
            "0",
            "--fit",
            "off",
            "--log-colors",
            "off",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    for name in [
        "SystemRoot",
        "WINDIR",
        "TEMP",
        "TMP",
        "TMPDIR",
        "HOME",
        "LOCALAPPDATA",
    ] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    match backend {
        Backend::Cpu => command.args([
            "--device",
            "none",
            "--n-gpu-layers",
            "0",
            "--no-kv-offload",
            "--no-op-offload",
        ]),
        Backend::Metal => command.args(["--device", "MTL0", "--n-gpu-layers", "99"]),
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    Ok(command)
}

pub(crate) fn launch(
    resources: &Resources,
    files: &Files,
    backend: Backend,
    key: &str,
    alias: &str,
) -> Result<(Arc<Process>, BoundPort), Error> {
    let mut command = build_command(resources, files, backend, key, alias)?;
    let mut child = command.spawn().map_err(|_| Error::Process)?;
    let pipe = child.stderr.take().expect("configured stderr pipe");
    let process = Arc::new(Process {
        child: Mutex::new(child),
    });
    let (tx, rx) = oneshot::channel();
    std::thread::Builder::new()
        .spawn(move || read_port(pipe, backend, tx))
        .map_err(|_| Error::Process)?;
    Ok((process, rx))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn only_one_exact_ipv4_address_is_accepted() {
        assert_eq!(
            binding(b"srv  server_on_li: listening on http://127.0.0.1:41723\r\n"),
            Some(Ok(41723))
        );
        for addr in [
            "localhost:123",
            "0.0.0.0:123",
            "[::1]:123",
            "127.0.0.1:0",
            "127.0.0.1:42/path",
            "127.0.0.1:65536",
        ] {
            assert_eq!(
                binding(format!("srv  server_on_li: listening on http://{addr}").as_bytes()),
                Some(Err(Error::Binding))
            );
        }
    }

    #[test]
    fn sleeping_child_fixture() {
        if std::env::var_os("QEVU_TEST_CHILD").is_some() {
            std::thread::sleep(std::time::Duration::from_secs(20));
        }
    }

    #[test]
    fn stops_and_reaps_owned_process() {
        let process = spawn_sleeping_child();
        process.alive().unwrap();
        process.stop().unwrap();
        assert!(matches!(process.alive(), Err(Error::Exited(_))));
        process.stop().unwrap();
    }

    pub(crate) fn spawn_sleeping_child() -> Arc<Process> {
        let child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "process::tests::sleeping_child_fixture"])
            .env("QEVU_TEST_CHILD", "1")
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        Arc::new(Process {
            child: Mutex::new(child),
        })
    }

    #[test]
    fn command_clears_secrets_omits_key_from_argv_and_forces_offline_loopback() {
        use std::ffi::OsStr;
        let resources = Resources::fixture();
        let files = resources.acquire().unwrap();
        let canary_key = "CANARY_BEARER_KEY_9911";
        let cmd =
            build_command(&resources, &files, Backend::Cpu, canary_key, "qevu-alias").unwrap();
        let args: Vec<&str> = cmd.get_args().map(|a| a.to_str().unwrap()).collect();
        assert!(!args.iter().any(|a| a.contains(canary_key)));
        assert!(args.windows(2).any(|w| w == ["--host", "127.0.0.1"]));
        assert!(args.windows(2).any(|w| w == ["--port", "0"]));
        assert!(args.contains(&"--offline"));
        assert!(args.contains(&"--no-ui"));
        assert!(args.contains(&"--no-agent"));
        assert!(args.contains(&"--no-ui-mcp-proxy"));

        let envs: Vec<(&OsStr, Option<&OsStr>)> = cmd.get_envs().collect();
        assert!(envs.contains(&(OsStr::new("LLAMA_API_KEY"), Some(OsStr::new(canary_key)))));
        assert!(!envs
            .iter()
            .any(|(k, _)| *k == OsStr::new("AWS_SECRET_ACCESS_KEY") || *k == OsStr::new("PATH")));
    }

    #[test]
    fn read_port_drains_canary_stderr_without_leaking_in_error() {
        let canary_prompt = "CANARY_PROMPT_8822";
        let canary_secret = "CANARY_KEY_SECRET_9911";
        let payload = format!(
            "{canary_prompt} {canary_secret}\nsrv  server_on_li: listening on http://127.0.0.1:41234\n{canary_prompt}\n"
        );
        let mut cursor = std::io::Cursor::new(payload.as_bytes());
        let (tx, rx) = oneshot::channel();
        read_port(&mut cursor, Backend::Cpu, tx);
        let err = rx.blocking_recv().unwrap().unwrap_err();
        assert_eq!(err, Error::Identity);
        let rendered = format!("{err} {err:?}");
        assert!(!rendered.contains(canary_prompt));
        assert!(!rendered.contains(canary_secret));
        assert_eq!(cursor.position() as usize, payload.len());
    }
}

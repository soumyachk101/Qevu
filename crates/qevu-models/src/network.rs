//! [INPUT]: Host consent for one pinned artifact and an exclusive writer reservation.
//! [OUTPUT]: Bounded HTTPS transfer with strong-validator resume and verified promotion.
//! [POS]: Model transfers only. ModelManager owns storage and verification.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use super::*;
use reqwest::header::{self, HeaderMap, HeaderName};
use reqwest::{Client, Response, StatusCode, Url};
use std::future::Future;

const SESSION_LIMIT: Duration = Duration::from_secs(4 * 60 * 60);
const STALE_AFTER: Duration = Duration::from_secs(7 * 24 * 60 * 60);

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Resume {
    pub(super) offset: u64,
    pub(super) tag: String,
}

fn strong_tag(value: &str) -> bool {
    let b = value.as_bytes();
    (2..=256).contains(&b.len())
        && b[0] == b'"'
        && b[b.len() - 1] == b'"'
        && b[1..b.len() - 1]
            .iter()
            .all(|c| *c == 0x21 || (0x23..=0x7e).contains(c))
}

pub(super) fn validator(paths: &Paths, spec: &Artifact) -> Result<Option<Resume>> {
    let Some(file) = store::read(&paths.part)? else {
        return Ok(None);
    };
    let meta = file.metadata()?;
    let offset = meta.len();
    if offset == 0
        || offset > spec.bytes
        || meta
            .modified()?
            .elapsed()
            .is_ok_and(|age| age >= STALE_AFTER)
    {
        return Ok(None);
    }
    let Some(tag_file) = store::read(&paths.tag)? else {
        return Ok(None);
    };
    let mut bytes = Vec::new();
    tag_file.take(323).read_to_end(&mut bytes)?;
    let Some((digest, tag)) = std::str::from_utf8(&bytes)
        .ok()
        .and_then(|s| s.split_once('\n'))
    else {
        return Ok(None);
    };
    if digest != spec.sha256 || !strong_tag(tag) {
        return Ok(None);
    }
    Ok(Some(Resume {
        offset,
        tag: tag.to_owned(),
    }))
}

pub(super) fn destination(url: &Url) -> Result<()> {
    if url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && matches!(
            url.host_str(),
            Some(
                "huggingface.co"
                    | "cas-bridge.xethub.hf.co"
                    | "us.aws.cdn.hf.co"
                    | "us.gcp.cdn.hf.co"
                    | "cdn-lfs-us-1.hf.co"
                    | "cdn-lfs-eu-1.hf.co"
            )
        )
    {
        Ok(())
    } else {
        Err(Error::DestinationDenied)
    }
}

fn header_value(headers: &HeaderMap, name: HeaderName) -> Result<Option<&str>> {
    let all = headers.get_all(name);
    let mut values = all.iter();
    let first = values.next();
    if values.next().is_some() {
        return Err(Error::InvalidResponse);
    }
    first
        .map(|h| h.to_str().map_err(|_| Error::InvalidResponse))
        .transpose()
}

fn network_error(e: reqwest::Error) -> Error {
    if e.is_timeout() {
        Error::Timeout
    } else {
        Error::Network
    }
}

async fn fetch(client: &Client, mut url: Url, resume: Option<Resume>) -> Result<Response> {
    for _ in 0..=5 {
        destination(&url)?;
        let mut req = client
            .get(url.clone())
            .header(header::ACCEPT_ENCODING, "identity");
        if let Some(r) = &resume {
            req = req
                .header(header::RANGE, format!("bytes={}-", r.offset))
                .header(header::IF_RANGE, r.tag.as_str());
        }
        let res = req.send().await.map_err(network_error)?;
        if !matches!(res.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok(res);
        }
        let location =
            header_value(res.headers(), header::LOCATION)?.ok_or(Error::InvalidResponse)?;
        url = url.join(location).map_err(|_| Error::DestinationDenied)?;
    }
    Err(Error::DestinationDenied)
}

struct BodyPlan<'a> {
    offset: u64,
    tag: Option<&'a str>,
}

fn body_plan<'a>(
    response: &'a Response,
    spec: &Artifact,
    resume: Option<&Resume>,
) -> Result<BodyPlan<'a>> {
    let headers = response.headers();
    if header_value(headers, header::CONTENT_ENCODING)?
        .is_some_and(|s| !s.eq_ignore_ascii_case("identity"))
    {
        return Err(Error::InvalidResponse);
    }
    let tag = header_value(headers, header::ETAG)?.filter(|t| strong_tag(t));
    let range = header_value(headers, header::CONTENT_RANGE)?;
    let offset = match response.status() {
        StatusCode::OK if range.is_none() => 0,
        StatusCode::PARTIAL_CONTENT => {
            let r = resume.ok_or(Error::InvalidResponse)?;
            let expected = format!("bytes {}-{}/{}", r.offset, spec.bytes - 1, spec.bytes);
            if tag != Some(r.tag.as_str()) || range != Some(expected.as_str()) {
                return Err(Error::InvalidResponse);
            }
            r.offset
        }
        StatusCode::OK | StatusCode::RANGE_NOT_SATISFIABLE => return Err(Error::InvalidResponse),
        _ => return Err(Error::Network),
    };
    if let Some(length) = header_value(headers, header::CONTENT_LENGTH)? {
        if length.is_empty()
            || !length.bytes().all(|b| b.is_ascii_digit())
            || length.parse::<u64>().ok() != Some(spec.bytes - offset)
        {
            return Err(Error::SizeMismatch);
        }
    }
    Ok(BodyPlan { offset, tag })
}

/// A single host-approved transfer. Dropping the job releases both reservations.
pub struct ModelDownload {
    model_id: String,
    spec: Artifact,
    paths: Paths,
    root: PathBuf,
    cancel: Cancellation,
    _locks: (File, File),
}

impl ModelManager {
    /// Call only after native confirmation. Reserve before dispatching the worker.
    /// A retry requires fresh approval and gets a new cancellation token.
    pub fn approve_model_download(&self, model_id: &str) -> Result<ModelDownload> {
        let model = self.model(model_id)?;
        self.reserve(model, model.text(), Cancellation::default())
    }

    fn reserve(
        &self,
        model: &Manifest,
        spec: &Artifact,
        cancel: Cancellation,
    ) -> Result<ModelDownload> {
        cancel.check()?;
        let paths = self.paths(spec);
        let locks = self.writer(&paths)?;
        Ok(ModelDownload {
            model_id: model.model_id.clone(),
            spec: spec.clone(),
            paths,
            root: self.root.clone(),
            cancel,
            _locks: locks,
        })
    }

    /// Run on a host worker with a Tokio runtime. Hashing and filesystem calls are synchronous.
    pub async fn download(
        &self,
        grant: DownloadGrant,
        cancel: &Cancellation,
        mut progress: impl FnMut(Progress),
    ) -> Result<()> {
        self.reserve(self.manifest(), self.artifact(grant.0), cancel.clone())?
            .run(&mut progress)
            .await
    }
}

impl ModelDownload {
    /// Retain this job-specific handle in the host. It also cancels a pending request.
    pub fn cancellation(&self) -> Cancellation {
        self.cancel.clone()
    }

    pub async fn download(self, mut progress: impl FnMut(ModelProgress)) -> Result<()> {
        let model_id = self.model_id.clone();
        self.run(&mut |event| {
            progress(ModelProgress {
                model_id: model_id.clone(),
                progress: event,
            });
        })
        .await
    }

    async fn run(self, progress: &mut impl FnMut(Progress)) -> Result<()> {
        self.cancel.check()?;
        let spec = &self.spec;
        let url = Url::parse(&spec.url).map_err(|_| Error::InvalidManifest)?;
        destination(&url)?;
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .referer(false)
            .https_only(true)
            .no_gzip()
            .no_brotli()
            .no_zstd()
            .no_deflate()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(30))
            .timeout(SESSION_LIMIT)
            .build()
            .map_err(network_error)?;
        self.transfer(progress, |r| fetch(&client, url, r)).await
    }

    pub(super) async fn transfer<F, Fut>(
        self,
        progress: &mut impl FnMut(Progress),
        request: F,
    ) -> Result<()>
    where
        F: FnOnce(Option<Resume>) -> Fut,
        Fut: Future<Output = Result<Response>>,
    {
        let spec = &self.spec;
        let paths = &self.paths;
        let cancel = &self.cancel;
        cancel.check()?;
        if let Some(file) = store::read(&paths.active)? {
            match verify(file, spec, cancel, progress) {
                Ok(()) => return paths.clear_download(),
                Err(Error::DigestMismatch | Error::SizeMismatch) => (),
                Err(e) => return Err(e),
            }
        }
        let resume = validator(paths, spec)?;
        if resume.is_none() {
            paths.clear_download()?;
        }
        let initial = resume.as_ref().map_or(0, |r| r.offset);
        store::space(&self.root, spec.bytes - initial)?;
        let work = async {
            if initial < spec.bytes {
                let mut response = request(resume.clone()).await?;
                let plan = body_plan(&response, spec, resume.as_ref())?;
                let mut bytes = plan.offset;
                let mut file = if bytes == 0 {
                    paths.clear_download()?;
                    store::space(&self.root, spec.bytes)?;
                    let file = store::new_file(&paths.part)?;
                    if let Some(tag) = plan.tag {
                        let mut sidecar = store::new_file(&paths.tag)?;
                        write!(sidecar, "{}\n{tag}", spec.sha256)?;
                        sidecar.sync_all()?;
                    }
                    file
                } else {
                    store::append(&paths.part)?
                };
                progress(spec.progress(Phase::Downloading, bytes));
                loop {
                    cancel.check()?;
                    let Some(chunk) = response.chunk().await.map_err(network_error)? else {
                        break;
                    };
                    if chunk.len() as u64 > spec.bytes - bytes {
                        return Err(Error::SizeMismatch);
                    }
                    file.write_all(&chunk)?;
                    bytes += chunk.len() as u64;
                    progress(spec.progress(Phase::Downloading, bytes));
                }
                if bytes != spec.bytes {
                    return Err(Error::SizeMismatch);
                }
                file.sync_all()?;
            }
            ModelManager::install(&paths.part, paths, spec, cancel, progress)?;
            paths.clear_download()
        };
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(Error::Cancelled),
            outcome = tokio::time::timeout(SESSION_LIMIT, work) => outcome.unwrap_or(Err(Error::Timeout)),
        };
        if matches!(
            result,
            Err(Error::DigestMismatch | Error::SizeMismatch | Error::InvalidResponse)
        ) || (result.is_err() && validator(paths, spec)?.is_none())
        {
            paths.clear_download()?;
        }
        result
    }
}

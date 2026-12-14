use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};

use axum::{
    Router,
    body::Body,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use regex::Regex;
use tokio::{net::TcpListener, task::JoinHandle};
use url::Url;

use crate::network;

static KEY_URI: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"\bURI="([^"]*)""#).unwrap());
const TIMEOUT: Duration = Duration::from_secs(15);

struct Source {
    prefix: String,
    token: String,
    trusted_host: Option<String>,
    proxy: Option<&'static str>,
}

pub struct Relay {
    pub url: String,
    task: JoinHandle<()>,
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Relay {
    pub async fn start(target: Url, trusted_host: Option<String>) -> std::io::Result<Self> {
        Self::start_via(target, trusted_host, None).await
    }

    pub async fn start_via(
        target: Url,
        trusted_host: Option<String>,
        proxy: Option<&'static str>,
    ) -> std::io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let token = hex::encode(rand::random::<[u8; 32]>());
        let prefix = format!("http://{}/{token}/", listener.local_addr()?);
        let state = Arc::new(Source {
            prefix,
            token,
            trusted_host,
            proxy,
        });
        let url = encoded(&state, &target);
        let router = Router::new()
            .route("/{token}/{asset}", get(asset))
            .with_state(state);
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        Ok(Self { url, task })
    }
}

fn proxied(source: &Source, base: &Url, raw: &str) -> Option<String> {
    let next = base.join(raw).ok()?;
    let next = network::http_url(next.as_str()).ok()?;
    Some(encoded(source, &next))
}

fn encoded(source: &Source, target: &Url) -> String {
    let suffix = target
        .path()
        .rsplit_once('.')
        .map(|(_, ext)| ext)
        .filter(|ext| {
            matches!(
                *ext,
                "m3u8"
                    | "aac"
                    | "ac3"
                    | "m4s"
                    | "mp4"
                    | "m4a"
                    | "mp3"
                    | "mpegts"
                    | "ogg"
                    | "ts"
                    | "vtt"
                    | "wav"
                    | "webvtt"
                    | "cmfv"
                    | "cmfa"
                    | "fmp4"
            )
        })
        .unwrap_or("ts");
    format!(
        "{}{}.{suffix}",
        source.prefix,
        URL_SAFE_NO_PAD.encode(target.as_str())
    )
}

fn rewrite(source: &Source, base: &Url, manifest: &str) -> Option<String> {
    let mut output = String::new();
    for line in manifest.lines() {
        let line = line.trim();
        if line.starts_with('#') {
            let mut from = 0;
            for capture in KEY_URI.captures_iter(line) {
                let link = capture.get(1)?;
                output.push_str(&line[from..link.start()]);
                output.push_str(&proxied(source, base, link.as_str())?);
                from = link.end();
            }
            output.push_str(&line[from..]);
        } else if !line.is_empty() {
            output.push_str(&proxied(source, base, line)?);
        }
        output.push('\n');
    }
    Some(output)
}

async fn asset(
    State(source): State<Arc<Source>>,
    Path((token, asset)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    use subtle::ConstantTimeEq;
    if !bool::from(source.token.as_bytes().ct_eq(token.as_bytes())) || asset.len() > 4096 {
        return StatusCode::NOT_FOUND.into_response();
    }
    let url = asset
        .rsplit_once('.')
        .and_then(|(asset, _)| URL_SAFE_NO_PAD.decode(asset).ok())
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .and_then(|url| network::http_url(&url).ok());
    let Some(url) = url else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let mut request = HeaderMap::new();
    if let Some(range) = headers.get("range") {
        request.insert("range", range.clone());
    }
    let Ok(mut upstream) = network::get_via(
        url,
        request,
        source.trusted_host.as_deref(),
        TIMEOUT,
        source.proxy,
    )
    .await
    else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    if !upstream.status().is_success() {
        return upstream.status().into_response();
    }
    let base = upstream.url().clone();
    let Ok(first) = upstream.chunk().await else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let manifest_mime = upstream
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().contains("mpegurl"));
    let is_manifest = manifest_mime
        || base.path().to_ascii_lowercase().ends_with(".m3u8")
        || first.as_ref().is_some_and(|first| {
            first
                .strip_prefix(b"\xef\xbb\xbf")
                .unwrap_or(first)
                .starts_with(b"#EXTM3U")
        });
    if is_manifest {
        let mut bytes = first.map_or_else(Vec::new, |first| first.to_vec());
        loop {
            match upstream.chunk().await {
                Ok(Some(chunk)) if bytes.len() + chunk.len() <= 4 << 20 => bytes.extend(chunk),
                Ok(None) => break,
                _ => return StatusCode::BAD_GATEWAY.into_response(),
            }
        }
        let Some(playlist) = std::str::from_utf8(&bytes)
            .ok()
            .and_then(|text| rewrite(&source, &base, text.trim_start_matches('\u{feff}')))
        else {
            return StatusCode::BAD_GATEWAY.into_response();
        };
        return (
            [("content-type", "application/vnd.apple.mpegurl")],
            playlist,
        )
            .into_response();
    }
    let mut response = Response::builder().status(upstream.status());
    for key in [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
    ] {
        if let Some(value) = upstream.headers().get(key) {
            response = response.header(key, value);
        }
    }
    let stream = async_stream::stream! {
        if let Some(first)=first { yield Ok(first); }
        while let Some(next)=upstream.chunk().await.transpose(){ yield next; }
    };
    response
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

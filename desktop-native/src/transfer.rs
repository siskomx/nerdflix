use std::{path::Path, time::Duration};

use anyhow::{Context, Result, bail};
use futures_util::TryStreamExt;
use reqwest::{Body, Client, RequestBuilder};
use serde_json::Value;
use tokio_util::io::ReaderStream;

async fn send(request: RequestBuilder) -> Result<Value> {
    let response = request.send().await.map_err(reqwest::Error::without_url)?;
    let status = response.status();
    let result = response.json::<Value>().await;
    if !status.is_success() {
        if let Some(message) = result
            .as_ref()
            .ok()
            .and_then(|value| value["error"].as_str())
        {
            bail!("{message}");
        }
        bail!("server returned {status}");
    }
    Ok(result?)
}

pub async fn libraries(client: &Client, base: &str, token: &str) -> Result<Value> {
    send(
        client
            .get(format!("{base}/api/libraries"))
            .bearer_auth(token)
            .timeout(Duration::from_secs(25)),
    )
    .await
}

pub async fn scan(client: &Client, base: &str, token: &str) -> Result<Value> {
    send(
        client
            .post(format!("{base}/api/scan"))
            .bearer_auth(token)
            .json(&serde_json::json!({})),
    )
    .await
}

pub async fn upload(
    client: &Client,
    base: &str,
    token: &str,
    library: u64,
    path: &Path,
    on_progress: impl FnMut(u64, u64) + Send + 'static,
) -> Result<Value> {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .context("expected a Unicode file name")?;
    upload_as(client, base, token, library, path, name, on_progress).await
}

pub(crate) async fn upload_as(
    client: &Client,
    base: &str,
    token: &str,
    library: u64,
    path: &Path,
    name: &str,
    mut on_progress: impl FnMut(u64, u64) + Send + 'static,
) -> Result<Value> {
    let file = tokio::fs::File::open(path)
        .await
        .context("open upload file")?;
    let size = file.metadata().await?.len();
    let mut sent = 0;
    let mut reported = 0;
    let stream = ReaderStream::new(file).map_ok(move |bytes| {
        sent += bytes.len() as u64;
        if sent - reported >= 1 << 20 || sent == size {
            on_progress(sent, size);
            reported = sent;
        }
        bytes
    });
    send(
        client
            .post(format!("{base}/api/upload"))
            .bearer_auth(token)
            .query(&[("library", library.to_string()), ("name", name.to_owned())])
            .header("content-type", "application/octet-stream")
            .header("content-length", size)
            .body(Body::wrap_stream(stream)),
    )
    .await
}

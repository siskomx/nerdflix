//! The app installers that this server offers. Apps look here for updates, not on the release page,
//! so a published server image collects the files of its own release.
use std::{path::Path, time::Duration};

use reqwest::header::HeaderMap;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::{http::Shared, network};

const FILES: [(&str, &str); 3] = [
    ("tv", "tv.apk"),
    ("phone", "phone.apk"),
    ("desktop", "desktop.exe"),
];
const LIMIT: u64 = 500 << 20;

/// (0, 2, 10) from "0.2.10" in either kind of manifest.
fn version(manifest: &Value) -> Option<Vec<u64>> {
    manifest["versionName"]
        .as_str()
        .or(manifest["version"].as_str())?
        .split('.')
        .map(|part| part.parse().ok())
        .collect()
}

pub fn worker(state: &Shared) -> tokio::task::JoinHandle<()> {
    let folder = state.data_dir.join("apps");
    let release = std::env::var("APP_RELEASE_URL")
        .ok()
        .filter(|url| url.starts_with("https://"));
    tokio::spawn(async move {
        let Some(release) = release else {
            return;
        };
        // The image is published some minutes before the files are.
        while let Err(error) = collect(&release, &folder).await {
            eprintln!("Nerdflix app downloads: {error}. Trying again in an hour.");
            tokio::time::sleep(Duration::from_secs(3600)).await;
        }
    })
}

async fn collect(release: &str, folder: &Path) -> Result<(), String> {
    tokio::fs::create_dir_all(folder)
        .await
        .map_err(|error| error.to_string())?;
    for (name, file) in FILES {
        let bytes = network::read(fetch(release, &format!("{name}.json"), 20).await?, 4096).await?;
        let manifest: Value = serde_json::from_slice(&bytes).map_err(|_| "bad app details")?;
        let offered = version(&manifest).ok_or("bad app version")?;
        let current = tokio::fs::read(folder.join(format!("{name}.json")))
            .await
            .ok()
            .and_then(|bytes| version(&serde_json::from_slice(&bytes).ok()?));
        // Files that someone published by hand may be newer than this server.
        if current.is_some_and(|current| current >= offered) {
            continue;
        }
        let part = folder.join(format!("{file}.part"));
        let saved = save(release, file, &part, &manifest).await;
        if saved.is_err() {
            let _ = tokio::fs::remove_file(&part).await;
        }
        saved?;
        // The details follow their file, so an app never reads a version that is not there yet.
        for (from, to) in [
            (part, folder.join(file)),
            (
                folder.join(format!("{name}.json.part")),
                folder.join(format!("{name}.json")),
            ),
        ] {
            if to.extension().is_some_and(|kind| kind == "json") {
                tokio::fs::write(&from, &bytes)
                    .await
                    .map_err(|error| error.to_string())?;
            }
            tokio::fs::rename(from, to)
                .await
                .map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

async fn fetch(release: &str, file: &str, seconds: u64) -> Result<reqwest::Response, String> {
    let url = network::http_url(&format!("{release}/{file}"))?;
    let response = network::get_via(
        url,
        HeaderMap::new(),
        cfg!(test).then_some("127.0.0.1"), // the test's own release page
        Duration::from_secs(seconds),
        None,
    )
    .await?;
    if !response.status().is_success() {
        return Err(format!("{file}: HTTP {}", response.status().as_u16()));
    }
    Ok(response)
}

async fn save(release: &str, file: &str, part: &Path, manifest: &Value) -> Result<(), String> {
    let mut response = fetch(release, file, 3600).await?;
    let mut output = tokio::fs::File::create(part)
        .await
        .map_err(|error| error.to_string())?;
    let mut digest = Sha256::new();
    let mut size = 0;
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        size += chunk.len() as u64;
        if size > LIMIT {
            return Err(format!("{file} is too large"));
        }
        digest.update(&chunk);
        output
            .write_all(&chunk)
            .await
            .map_err(|error| error.to_string())?;
    }
    output.flush().await.map_err(|error| error.to_string())?;
    if manifest["sha256"].as_str() != Some(hex::encode(digest.finalize()).as_str()) {
        return Err(format!("{file} did not match its checksum"));
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn versions_compare_as_numbers() {
    let of = |text: &str| version(&serde_json::from_str(text).unwrap());
    assert!(of(r#"{"versionName":"0.2.10"}"#) > of(r#"{"version":"0.2.9"}"#));
    assert_eq!(of(r#"{"versionName":"dev"}"#), None);
}

#[cfg(test)]
#[tokio::test]
async fn collects_newer_files_and_refuses_damaged_ones() {
    use axum::{Router, extract::Path as Name};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let release = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new().route(
        "/{name}",
        axum::routing::get(|Name(name): Name<String>| async move {
            let sum = hex::encode(Sha256::digest(b"installer"));
            match name.as_str() {
                "tv.json" => {
                    format!(r#"{{"versionCode":2,"versionName":"0.2.10","sha256":"{sum}"}}"#)
                }
                "phone.json" => {
                    format!(r#"{{"versionCode":2,"versionName":"0.2.9","sha256":"{sum}"}}"#)
                }
                "desktop.json" => r#"{"version":"0.2.10","sha256":"wrong"}"#.into(),
                _ => "installer".into(),
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let folder = tempfile::tempdir().unwrap();
    let read = |name: &str| std::fs::read_to_string(folder.path().join(name)).ok();
    std::fs::write(folder.path().join("tv.json"), r#"{"versionName":"0.2.8"}"#).unwrap();
    std::fs::write(
        folder.path().join("phone.json"),
        r#"{"versionName":"0.2.11"}"#,
    )
    .unwrap();

    let error = collect(&release, folder.path()).await.unwrap_err();
    server.abort();

    assert!(error.contains("checksum"), "{error}");
    assert_eq!(read("tv.apk").as_deref(), Some("installer"));
    assert!(read("tv.json").unwrap().contains("0.2.10"));
    assert_eq!(read("phone.apk"), None);
    assert!(read("phone.json").unwrap().contains("0.2.11"));
    assert_eq!(read("desktop.exe"), None);
    assert_eq!(read("desktop.json"), None);
    assert_eq!(read("desktop.exe.part"), None);
}

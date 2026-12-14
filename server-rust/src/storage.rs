use std::{fs::File as StdFile, io, path::Path};

use serde::Deserialize;
use tokio::fs::File;

#[derive(Deserialize)]
pub struct StorageItem {
    pub key: String,
    pub name: String,
    pub length: u64,
    pub duration: Option<f64>,
}

pub struct ReadRegion {
    pub file: StdFile,
    pub offset: u64,
    pub length: u64,
}

#[derive(Deserialize)]
pub struct DocumentVideo {
    pub video: String,
    pub audio: Option<String>,
    pub height: i64,
}

// Provider operations are blocking and run on Tokio's blocking pool. A failed
// inventory is distinct from an empty, fully enumerated library.
pub trait StorageProvider: Send + Sync {
    fn list(&self, source: &str) -> io::Result<Vec<StorageItem>>;
    fn open(&self, source: &str, key: &str) -> io::Result<ReadRegion>;
    fn inspect_video(&self, _source: &str, _key: &str) -> io::Result<Option<DocumentVideo>> {
        Ok(None)
    }
    fn prepare_mp4(
        &self,
        _source: &str,
        _key: &str,
        _max_height: Option<i64>,
        _encode: bool,
    ) -> io::Result<Option<String>> {
        Ok(None)
    }
    fn open_mp4(&self, _source: &str, _key: &str, _ticket: &str) -> io::Result<ReadRegion> {
        Err(io::ErrorKind::NotFound.into())
    }
}

const VIRTUAL_ROOT: &str = "/.nerdflix-documents/";

pub(crate) fn source_path(source: &str) -> String {
    format!("{VIRTUAL_ROOT}{}", hex::encode(crate::auth::sha(source)))
}

pub(crate) fn document_path(source: &str, key: &str, ext: &str) -> String {
    format!(
        "{}/{}.{ext}",
        source_path(source),
        hex::encode(crate::auth::sha(key))
    )
}

pub(crate) fn is_document(path: &Path) -> bool {
    path.to_str()
        .is_some_and(|value| value.starts_with(VIRTUAL_ROOT))
}

pub(crate) async fn open_file(path: &Path) -> io::Result<(File, u64, u64)> {
    let file = File::open(path).await?;
    let meta = file.metadata().await?;
    if !meta.is_file() {
        return Err(io::ErrorKind::NotFound.into());
    }
    Ok((file, 0, meta.len()))
}

pub(crate) async fn webdav_media(
    state: &crate::http::Shared,
    path: &Path,
) -> crate::http::ApiResult<Option<(crate::host_webdav::WebDav, String)>> {
    if !is_document(path) || state.webdav.lock().unwrap().is_empty() {
        return Ok(None);
    }
    let path = path.to_string_lossy().into_owned();
    let (source, key): (String, String) = crate::http::with_db(state.clone(), move |db, _| {
        db.query_row(
            "SELECT source, provider_key FROM host_documents WHERE path=?1",
            [path],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| crate::http::ApiError::missing())
    })
    .await?;
    Ok(state
        .webdav
        .lock()
        .unwrap()
        .get(&source)
        .cloned()
        .map(|source| (source, key)))
}

pub(crate) async fn open_media(
    state: crate::http::Shared,
    path: &Path,
) -> crate::http::ApiResult<(File, u64, u64)> {
    use crate::http::ApiError;
    if !is_document(path) {
        return open_file(path).await.map_err(|_| ApiError::missing());
    }
    let provider = state.storage.clone().ok_or_else(ApiError::missing)?;
    let (source, key) = document_location(state, path).await?;
    open_region(move || provider.open(&source, &key)).await
}

async fn document_location(
    state: crate::http::Shared,
    path: &Path,
) -> crate::http::ApiResult<(String, String)> {
    use crate::http::{ApiError, with_db};
    let path = path.to_str().ok_or_else(ApiError::missing)?.to_owned();
    with_db(state, move |db, _| {
        db.query_row(
            "SELECT source, provider_key FROM host_documents WHERE path=?1",
            [path],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| ApiError::missing())
    })
    .await
}

async fn playback_source(
    state: crate::http::Shared,
    path: &Path,
) -> crate::http::ApiResult<(String, String)> {
    use crate::http::ApiError;
    if is_document(path) {
        let (source, key) = document_location(state, path).await?;
        return if source.starts_with("content:") {
            Ok((source, key))
        } else {
            Err(ApiError::missing())
        };
    }
    if !state
        .recording_dir
        .as_deref()
        .is_some_and(|directory| path.parent() == Some(directory))
    {
        return Err(ApiError::missing());
    }
    let file = path
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| {
            name.ends_with(".ts") && !name.starts_with('.') && !name.contains(['/', '\\'])
        })
        .ok_or_else(ApiError::missing)?
        .to_owned();
    if !tokio::fs::canonicalize(path)
        .await
        .is_ok_and(|canonical| canonical == path)
    {
        return Err(ApiError::missing());
    }
    // The caller resolved a visible catalog item. A completed recording remains
    // in that catalog after the corresponding schedule entry is removed.
    Ok(("recording:".into(), file))
}

pub(crate) async fn prepare_playback_mp4(
    state: crate::http::Shared,
    path: &Path,
    max_height: Option<i64>,
    encode: bool,
) -> Option<String> {
    let provider = state.storage.clone()?;
    let (source, key) = playback_source(state, path).await.ok()?;
    let seconds = if encode { 28 } else { 8 };
    tokio::time::timeout(
        std::time::Duration::from_secs(seconds),
        tokio::task::spawn_blocking(move || {
            provider.prepare_mp4(&source, &key, max_height, encode)
        }),
    )
    .await
    .ok()?
    .ok()?
    .ok()?
    .filter(|ticket| ticket.len() == 32 && ticket.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

pub(crate) async fn inspect_playback_video(
    state: crate::http::Shared,
    path: &Path,
) -> Option<DocumentVideo> {
    let provider = state.storage.clone()?;
    let (source, key) = playback_source(state, path).await.ok()?;
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        tokio::task::spawn_blocking(move || provider.inspect_video(&source, &key)),
    )
    .await
    .ok()?
    .ok()?
    .ok()?
}

pub(crate) async fn open_playback_mp4(
    state: crate::http::Shared,
    path: &Path,
    ticket: String,
) -> crate::http::ApiResult<(File, u64, u64)> {
    use crate::http::ApiError;
    if ticket.len() != 32 || !ticket.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ApiError::missing());
    }
    let provider = state.storage.clone().ok_or_else(ApiError::missing)?;
    let (source, key) = playback_source(state, path).await?;
    open_region(move || provider.open_mp4(&source, &key, &ticket)).await
}

async fn open_region(
    open: impl FnOnce() -> io::Result<ReadRegion> + Send + 'static,
) -> crate::http::ApiResult<(File, u64, u64)> {
    use crate::http::ApiError;
    let region = tokio::task::spawn_blocking(move || {
        use std::io::{Seek, SeekFrom};
        let mut region = open()?;
        region
            .offset
            .checked_add(region.length)
            .ok_or(io::ErrorKind::InvalidData)?;
        region.file.seek(SeekFrom::Start(region.offset))?;
        Ok::<_, io::Error>(region)
    })
    .await
    .map_err(|_| ApiError::missing())?
    .map_err(|_| ApiError::missing())?;
    Ok((File::from_std(region.file), region.offset, region.length))
}
#[cfg(test)]
#[tokio::test]
async fn hybrid_document_range() -> anyhow::Result<()> {
    use crate::{ReadRegion, ServerConfig, StorageItem, StorageProvider};
    use std::{path::PathBuf, sync::Arc};

    struct Source {
        path: PathBuf,
        size: u64,
    }
    impl StorageProvider for Source {
        fn list(&self, _source: &str) -> io::Result<Vec<StorageItem>> {
            Ok([
                ("stable-document", "Generated.mp4"),
                ("matroska", "Second.mkv"),
                ("vp9", "Third.webm"),
            ]
            .into_iter()
            .map(|(key, name)| StorageItem {
                key: key.into(),
                name: name.into(),
                length: self.size,
                duration: Some(1.0),
            })
            .collect())
        }
        fn open(&self, _source: &str, key: &str) -> io::Result<ReadRegion> {
            assert!(matches!(key, "stable-document" | "matroska" | "vp9"));
            Ok(ReadRegion {
                file: StdFile::open(&self.path)?,
                offset: 13,
                length: self.size,
            })
        }
        fn inspect_video(&self, _source: &str, key: &str) -> io::Result<Option<DocumentVideo>> {
            Ok((key == "vp9").then(|| DocumentVideo {
                video: "vp9".into(),
                audio: Some("opus".into()),
                height: 1080,
            }))
        }
        fn prepare_mp4(
            &self,
            source: &str,
            key: &str,
            max_height: Option<i64>,
            encode: bool,
        ) -> io::Result<Option<String>> {
            assert_eq!(source, "content:fixture-root");
            assert_eq!(max_height, Some(720));
            Ok(match (key, encode) {
                ("matroska", false) => Some("0123456789abcdef0123456789abcdef".into()),
                ("vp9", true) => Some("0123456789abcdef0123456789abcdee".into()),
                _ => None,
            })
        }
        fn open_mp4(&self, source: &str, key: &str, ticket: &str) -> io::Result<ReadRegion> {
            if !matches!(
                (key, ticket),
                ("matroska", "0123456789abcdef0123456789abcdef")
                    | ("vp9", "0123456789abcdef0123456789abcdee")
            ) {
                return Err(io::ErrorKind::NotFound.into());
            }
            self.open(source, key)
        }
    }

    let work = tempfile::tempdir()?;
    let movie = work.path().join("fixture.mp4");
    let result = std::process::Command::new("ffmpeg")
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=s=32x32:d=1",
            "-c:v",
            "libx264",
        ])
        .arg(&movie)
        .status()?;
    anyhow::ensure!(result.success());
    let bytes = std::fs::read(movie)?;
    let container = work.path().join("offset.bin");
    let mut wrapped = vec![0; 13];
    wrapped.extend(&bytes);
    wrapped.extend([0; 3]);
    std::fs::write(&container, &wrapped)?;
    let mut config = ServerConfig::local(work.path().into(), work.path().into(), work.path());
    config.local_device_token = Some("disposable-viewer".into());
    config.storage = Some(Arc::new(Source {
        path: container,
        size: bytes.len() as u64,
    }));
    let host = crate::start(config).await?;
    assert_eq!(
        host.refresh_documents("content:fixture-root".into(), "Fixture".into())
            .await?,
        3
    );
    let client = reqwest::Client::new();
    let base = format!("http://{}", host.status().address);
    let response = client
        .post(format!("{base}/api/media/1/playback"))
        .bearer_auth("disposable-viewer")
        .json(&serde_json::json!({}))
        .send()
        .await?
        .error_for_status()?;
    let playback: serde_json::Value = response.json().await?;
    assert_eq!(playback["mode"], "direct");
    let url = format!("{base}{}", playback["url"].as_str().unwrap());
    let partial = client.get(url).header("range", "bytes=8-23").send().await?;
    assert_eq!(partial.status(), reqwest::StatusCode::PARTIAL_CONTENT);
    assert_eq!(partial.bytes().await?.as_ref(), &bytes[8..24]);
    let offer = |body: serde_json::Value| {
        client
            .post(format!("{base}/api/media/2/playback"))
            .bearer_auth("disposable-viewer")
            .json(&body)
    };
    let caps = serde_json::json!({"containers":["mp4"],"video":["h264"],"audio":["aac"]});
    let remux: serde_json::Value = offer(serde_json::json!({"caps":caps,"maxHeight":720}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let route = remux["url"].as_str().unwrap();
    assert!(route.starts_with("/api/stream/2/mp4/0123456789abcdef0123456789abcdef?"));
    assert_eq!(remux["conversion"], "remux");
    let partial = client
        .get(format!("{base}{route}"))
        .header("range", "bytes=8-23")
        .send()
        .await?;
    assert_eq!(partial.status(), reqwest::StatusCode::PARTIAL_CONTENT);
    assert_eq!(partial.headers()["content-type"], "video/mp4");
    assert_eq!(partial.bytes().await?.as_ref(), &bytes[8..24]);
    let own_container: serde_json::Value =
        offer(serde_json::json!({"caps":{"containers":["mkv"]}}))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
    assert!(
        own_container["url"]
            .as_str()
            .unwrap()
            .starts_with("/api/stream/2?")
    );
    assert_eq!(
        offer(serde_json::json!({"caps":caps,"maxHeight":720,"forceTranscode":true}))
            .send()
            .await?
            .status(),
        reqwest::StatusCode::FORBIDDEN
    );
    let transcode: serde_json::Value = client
        .post(format!("{base}/api/media/3/playback"))
        .bearer_auth("disposable-viewer")
        .json(&serde_json::json!({"caps":caps,"maxHeight":720}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(transcode["conversion"], "transcode");
    let partial = client
        .get(format!("{base}{}", transcode["url"].as_str().unwrap()))
        .header("range", "bytes=8-23")
        .send()
        .await?;
    assert_eq!(partial.status(), reqwest::StatusCode::PARTIAL_CONTENT);
    assert_eq!(partial.bytes().await?.as_ref(), &bytes[8..24]);
    host.stop().await
}

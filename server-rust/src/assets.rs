use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{LazyLock, Mutex},
    time::Duration,
};

use axum::{
    Extension, Json,
    extract::{Path as RoutePath, Query, State},
    http::{HeaderMap, Method},
    response::Response,
    routing::{get, post},
};
use regex::Regex;
use rusqlite::params;
use serde_json::{Value, json};
use tokio::{io::AsyncReadExt, sync::Semaphore, time::timeout};

use crate::{
    account::library_only,
    auth::Principal,
    content::verify,
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, local_file, with_db},
    playback::{file_response, input, playback_row, signed_url},
};

const DOWNLOAD_SIGN: i64 = 7_000_000_000;
const TRICK_SIGN: i64 = 9_000_000_000;
static LOUDNESS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#""input_i"\s*:\s*"?(-?[0-9]+(?:\.[0-9]+)?)"#).unwrap());

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
enum Kind {
    Download,
    Trick,
}

enum Status {
    Pending,
    Ready,
    Failed,
}

pub struct Builder {
    worker: Semaphore,
    jobs: Mutex<HashSet<(Kind, i64)>>,
    failures: Mutex<HashSet<(Kind, i64)>>,
    loudness: tokio::sync::Mutex<()>,
}

impl Default for Builder {
    fn default() -> Self {
        Self {
            worker: Semaphore::new(1),
            jobs: Mutex::default(),
            failures: Mutex::default(),
            loudness: tokio::sync::Mutex::default(),
        }
    }
}

impl Kind {
    fn file(self, state: &Shared, id: i64) -> PathBuf {
        let (dir, ext) = match self {
            Self::Download => ("downloads", "mp4"),
            Self::Trick => ("trickplay", "jpg"),
        };
        state.data_dir.join(dir).join(format!("{id}.{ext}"))
    }
}

#[derive(Clone, Copy)]
struct Trick {
    interval: u32,
    count: u32,
    rows: u32,
    height: u32,
}

impl Trick {
    fn from_media(row: &Value) -> Option<Self> {
        let duration = row["duration"].as_f64()?;
        let width = row["width"].as_f64()?;
        let height = row["height"].as_f64()?;
        if duration <= 20.0 || width <= 0.0 || height <= 0.0 || row["kind"] != "video" {
            return None;
        }
        let interval = (duration / 600.0).ceil().max(10.0) as u32;
        let count = (duration / f64::from(interval)).floor().clamp(1.0, 600.0) as u32;
        let height = ((160.0 * height / width / 2.0).round() * 2.0).clamp(2.0, 4096.0) as u32;
        Some(Self {
            interval,
            count,
            rows: count.div_ceil(10),
            height,
        })
    }
}

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile, Public};
    api.route("/media/{id}/download", Method::POST, Adults, post(download));
    api.route("/download/{id}", Method::GET, Public, get(download_file));
    api.route(
        "/media/{id}/trickplay",
        Method::GET,
        Profile,
        get(trickplay),
    );
    api.route("/trickplay/{id}", Method::GET, Public, get(trick_file));
    api.route("/library/loudness", Method::POST, Adults, post(loudness));
}

async fn request(
    state: Shared,
    kind: Kind,
    id: i64,
    media: PathBuf,
    trick: Option<Trick>,
    start: bool,
) -> Status {
    let output = kind.file(&state, id);
    if tokio::fs::try_exists(&output).await.unwrap_or(false) {
        return Status::Ready;
    }
    let failed = {
        let mut failures = state.assets.failures.lock().unwrap();
        if start {
            failures.remove(&(kind, id))
        } else {
            failures.contains(&(kind, id))
        }
    };
    if failed {
        return Status::Failed;
    }
    if start && state.assets.jobs.lock().unwrap().insert((kind, id)) {
        tokio::spawn(async move {
            let success = async {
                let _permit = state.assets.worker.acquire().await.ok()?;
                if tokio::fs::try_exists(&output).await.unwrap_or(false) {
                    return Some(());
                }
                build(&state, &media, &output, trick).await
            }
            .await
            .is_some();
            if !success {
                state.assets.failures.lock().unwrap().insert((kind, id));
            }
            state.assets.jobs.lock().unwrap().remove(&(kind, id));
        });
    }
    Status::Pending
}

async fn build(state: &Shared, media: &Path, output: &Path, trick: Option<Trick>) -> Option<()> {
    let parent = output.parent()?;
    tokio::fs::create_dir_all(parent).await.ok()?;
    let staging = tempfile::Builder::new()
        .prefix("build-")
        .tempdir_in(parent)
        .ok()?;
    let file = staging.path().join(output.file_name()?);
    let mut cmd = state.playback.ffmpeg();
    cmd.args(["-v", "error", "-nostdin", "-y"]);
    if trick.is_some() {
        cmd.args(["-skip_frame", "nokey", "-threads", "2"]);
    }
    input(&mut cmd, media);
    let seconds = if let Some(trick) = trick {
        let filter = format!(
            "fps=1/{},scale=160:-2,tile=10x{}",
            trick.interval, trick.rows
        );
        cmd.args(["-an", "-sn", "-vf", &filter, "-frames:v", "1", "-q:v", "6"]);
        15 * 60
    } else {
        cmd.args([
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-sn",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "26",
            "-maxrate",
            "2500k",
            "-bufsize",
            "5000k",
            "-vf",
            "scale=-2:'min(720,ih)'",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-ac",
            "2",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart",
        ]);
        6 * 3600
    };
    if !timeout(Duration::from_secs(seconds), cmd.arg(&file).status())
        .await
        .ok()?
        .ok()?
        .success()
    {
        return None;
    }
    tokio::fs::rename(file, output).await.ok()
}

async fn download(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult {
    let row = with_db(state.clone(), move |db, _| playback_row(db, id, p.profile)).await?;
    let media = PathBuf::from(row["path"].as_str().ok_or_else(ApiError::missing)?);
    let meta = tokio::fs::metadata(&media)
        .await
        .map_err(|_| ApiError::missing())?;
    if row["kind"] == "audio" {
        let ext = media
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let url = signed_url(&state.auth, p, &format!("/api/stream/{id}"), id, 21600);
        return Ok(Json(
            json!({"status":"ready","url":url,"size":meta.len(),"type":ext}),
        ));
    }
    match request(state.clone(), Kind::Download, id, media, None, true).await {
        Status::Failed => Err(ApiError::upstream("The server could not convert this file")),
        Status::Pending => Ok(Json(json!({"status":"pending"}))),
        Status::Ready => {
            let size = tokio::fs::metadata(Kind::Download.file(&state, id))
                .await
                .map_err(|_| ApiError::missing())?
                .len();
            let url = signed_url(
                &state.auth,
                p,
                &format!("/api/download/{id}"),
                DOWNLOAD_SIGN + id,
                21600,
            );
            Ok(Json(
                json!({"status":"ready","url":url,"size":size,"type":"mp4"}),
            ))
        }
    }
}

async fn trickplay(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
    Query(filter): Query<HashMap<String, String>>,
    method: Method,
) -> ApiResult {
    let row = with_db(state.clone(), move |db, _| playback_row(db, id, p.profile)).await?;
    let Some(plan) = Trick::from_media(&row) else {
        return Ok(Json(json!({"status":"none"})));
    };
    if filter.get("peek").is_some_and(|peek| !peek.is_empty())
        && !tokio::fs::try_exists(Kind::Trick.file(&state, id))
            .await
            .unwrap_or(false)
    {
        return Ok(Json(json!({"status":"none"})));
    }
    let media = PathBuf::from(row["path"].as_str().ok_or_else(ApiError::missing)?);
    match request(
        state.clone(),
        Kind::Trick,
        id,
        media,
        Some(plan),
        method != Method::HEAD,
    )
    .await
    {
        Status::Failed => Ok(Json(json!({"status":"none"}))),
        Status::Pending => Ok(Json(json!({"status":"pending"}))),
        Status::Ready => Ok(Json(
            json!({"status":"ready","url":signed_url(&state.auth,p,&format!("/api/trickplay/{id}"),TRICK_SIGN+id,21600),
            "interval":plan.interval,"count":plan.count,"cols":10,"rows":plan.rows,"w":160,"h":plan.height}),
        )),
    }
}

async fn asset(
    state: Shared,
    id: i64,
    kind: Kind,
    query: HashMap<String, String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let exp = query
        .get("exp")
        .and_then(|exp| exp.parse().ok())
        .ok_or_else(ApiError::unauthorized)?;
    let sig = query.get("sig").ok_or_else(ApiError::unauthorized)?;
    let (offset, ct) = match kind {
        Kind::Download => (DOWNLOAD_SIGN, "video/mp4"),
        Kind::Trick => (TRICK_SIGN, "image/jpeg"),
    };
    verify(&state, offset, id, exp, sig).await?;
    let path = kind.file(&state, id);
    if kind == Kind::Download {
        let device = crate::auth::link_of(sig);
        let response = resumable(&path, ct, &headers).await?;
        return Ok(crate::playback::while_paired(
            state,
            device,
            crate::playback::Watching::Download,
            response,
        ));
    }
    let mut response = local_file(&path, ct).await?;
    if kind == Kind::Trick {
        response.headers_mut().insert(
            "cache-control",
            axum::http::HeaderValue::from_static("private, max-age=86400"),
        );
    }
    Ok(response)
}

/// Browsers resume a download only when the file has a validator that still matches.
async fn resumable(path: &Path, ct: &str, headers: &HeaderMap) -> ApiResult<Response> {
    let metadata = tokio::fs::metadata(path)
        .await
        .map_err(|_| ApiError::missing())?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |age| age.as_millis());
    let etag = format!("\"{:x}-{modified:x}\"", metadata.len());
    let same = headers
        .get("if-range")
        .is_none_or(|value| value.as_bytes() == etag.as_bytes());
    let range = headers
        .get("range")
        .filter(|_| same)
        .and_then(|value| value.to_str().ok());
    let mut response = file_response(path, ct, range).await?;
    response
        .headers_mut()
        .insert("etag", etag.parse().map_err(ApiError::internal)?);
    Ok(response)
}

async fn download_file(
    State(state): State<Shared>,
    RoutePath(id): RoutePath<i64>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    asset(state, id, Kind::Download, query, headers).await
}

async fn trick_file(
    State(state): State<Shared>,
    RoutePath(id): RoutePath<i64>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    asset(state, id, Kind::Trick, query, headers).await
}

async fn loudness(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    let _guard = state.assets.loudness.lock().await;
    let pending = with_db(state.clone(), |db, _| {
        Ok(rows(
            db,
            "SELECT id,path FROM media WHERE kind='audio' AND missing=0
        AND gain IS NULL AND gain_src IS NULL LIMIT 10",
            [],
        )?)
    })
    .await?;
    let mut measured = 0;
    for file in pending {
        let id = file["id"].as_i64().unwrap();
        let path = Path::new(file["path"].as_str().unwrap_or(""));
        let mut command = state.playback.ffmpeg();
        command.args(["-hide_banner", "-nostats"]);
        input(&mut command, path);
        command
            .args([
                "-vn",
                "-af",
                "loudnorm=print_format=json",
                "-f",
                "null",
                "-",
            ])
            .stderr(Stdio::piped());
        let mut process = match command.spawn() {
            Ok(process) => process,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(error) => return Err(ApiError::internal(error)),
        };
        let stream = process.stderr.take().unwrap();
        let gain = timeout(Duration::from_secs(300), async move {
            let mut data = Vec::new();
            stream
                .take((4 << 20) + 1)
                .read_to_end(&mut data)
                .await
                .ok()?;
            if data.len() > 4 << 20 || !process.wait().await.ok()?.success() {
                return None;
            }
            let text = String::from_utf8_lossy(&data);
            let integrated = LOUDNESS
                .captures(&text)?
                .get(1)?
                .as_str()
                .parse::<f64>()
                .ok()?;
            Some(((-18.0 - integrated) * 100.0).round().div_euclid(1.0) / 100.0)
        })
        .await
        .ok()
        .flatten()
        .map(|g| g.clamp(-20.0, 6.0));
        with_db(state.clone(),move|db,_|{
            db.execute("UPDATE media SET gain=?,gain_src=? WHERE id=? AND gain IS NULL AND gain_src IS NULL",
                params![gain,if gain.is_some(){"measured"}else{"none"},id])?;
            Ok(())
        }).await?;
        measured += 1;
    }
    with_db(state.clone(),move|db,_|{
        let remaining:i64=db.query_row("SELECT count(*) FROM media WHERE kind='audio' AND missing=0 AND gain IS NULL AND gain_src IS NULL",[],|row|row.get(0))?;
        Ok(Json(json!({"measured":measured,"remaining":remaining})))
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn downloads_resume_only_while_the_file_is_unchanged() {
        let work = tempfile::tempdir().unwrap();
        let path = work.path().join("1.mp4");
        std::fs::write(&path, b"0123456789").unwrap();
        let get = async |headers: &[(&'static str, &str)]| {
            let mut map = HeaderMap::new();
            for (name, value) in headers {
                map.insert(*name, value.parse().unwrap());
            }
            let response = resumable(&path, "video/mp4", &map).await.unwrap();
            let etag = response.headers()["etag"].to_str().unwrap().to_owned();
            let status = response.status().as_u16();
            let body = axum::body::to_bytes(response.into_body(), 100)
                .await
                .unwrap();
            (status, body.to_vec(), etag)
        };
        let (status, body, etag) = get(&[]).await;
        assert_eq!((status, body.as_slice()), (200, &b"0123456789"[..]));
        let (status, body, _) = get(&[("range", "bytes=4-"), ("if-range", &etag)]).await;
        assert_eq!((status, body.as_slice()), (206, &b"456789"[..]));
        std::fs::write(&path, b"rebuilt file").unwrap();
        let (status, body, _) = get(&[("range", "bytes=4-"), ("if-range", &etag)]).await;
        assert_eq!((status, body.as_slice()), (200, &b"rebuilt file"[..]));
    }

    #[tokio::test]
    async fn trickplay_probe_preserves_pending_and_failed_jobs() {
        let work = tempfile::tempdir().unwrap();
        let state = crate::tests::app_state(&work);
        let media = work.path().join("fixture.mkv");
        let probe = || request(state.clone(), Kind::Trick, 1, media.clone(), None, false);
        assert!(matches!(probe().await, Status::Pending));
        assert!(state.assets.jobs.lock().unwrap().is_empty());

        state
            .assets
            .failures
            .lock()
            .unwrap()
            .insert((Kind::Trick, 1));
        assert!(matches!(probe().await, Status::Failed));
        assert!(matches!(probe().await, Status::Failed));
        assert!(matches!(
            request(state.clone(), Kind::Trick, 1, media, None, true).await,
            Status::Failed
        ));
        assert!(state.assets.failures.lock().unwrap().is_empty());
        assert!(state.assets.jobs.lock().unwrap().is_empty());
    }
}

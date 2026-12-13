use crate::{
    account::library_only,
    admin::CLIENT,
    auth::Principal,
    http::{Access, Api, ApiError, ApiResult, Shared},
    network,
};
use axum::{
    Extension, Json,
    extract::State,
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use std::{
    env,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tokio::{process::Command, time::timeout};

#[derive(Default)]
pub struct Rip {
    status: Mutex<RipStatus>,
}

#[derive(Default, Clone, Serialize)]
struct RipStatus {
    running: bool,
    done: usize,
    total: usize,
    dir: Option<PathBuf>,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Toc {
    first: u32,
    last: u32,
    lead_out: u32,
    offsets: Vec<u32>,
}

#[derive(Serialize)]
struct Disc {
    toc: Toc,
    id: String,
    release: Option<Value>,
}

pub fn routes(api: &mut Api) {
    api.route("/rip/disc", Method::GET, Access::Profile, get(disc));
    api.route("/rip", Method::POST, Access::Adults, post(start));
}

fn location() -> ApiResult<(PathBuf, String)> {
    let root = env::var_os("RIP_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| {
            ApiError::bad("CD ripping is off: set RIP_DIR (and RIP_DEVICE) on the server")
        })?;
    let device = env::var("RIP_DEVICE").unwrap_or_else(|_| "/dev/cdrom".into());
    Ok((root, device))
}

fn cdparanoia() -> Command {
    let mut cmd = Command::new("cdparanoia");
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd
}

fn parse_toc(text: &str) -> Option<Toc> {
    static ROW: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?m)^\s*([0-9]+)\.\s+([0-9]+)\s+\[[^\]]*\]\s+([0-9]+)\s+\[").unwrap()
    });
    let data: Vec<_> = ROW
        .captures_iter(text)
        .filter_map(|row| {
            Some((
                row[1].parse::<u32>().ok()?,
                row[2].parse::<u32>().ok()?,
                row[3].parse::<u32>().ok()?,
            ))
        })
        .take(99)
        .collect();
    let &(first, _, _) = data.first()?;
    let &(last, len, end) = data.last()?;
    Some(Toc {
        first,
        last,
        lead_out: end.checked_add(len)?.checked_add(150)?,
        offsets: data
            .iter()
            .filter_map(|(_, _, begin)| begin.checked_add(150))
            .collect(),
    })
}

fn id(toc: &Toc) -> String {
    let mut hex = format!("{:02X}{:02X}{:08X}", toc.first, toc.last, toc.lead_out);
    for track in 1_u32..=99 {
        let position = track
            .checked_sub(toc.first)
            .and_then(|track| toc.offsets.get(track as usize))
            .copied()
            .unwrap_or(0);
        hex.push_str(&format!("{position:08X}"));
    }
    STANDARD
        .encode(Sha1::digest(hex))
        .replace('+', ".")
        .replace('/', "_")
        .replace('=', "-")
}

fn list(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn credit(value: &Value) -> String {
    list(value)
        .map(|row| {
            format!(
                "{}{}",
                row["name"].as_str().unwrap_or(""),
                row["joinphrase"].as_str().unwrap_or("")
            )
        })
        .collect::<String>()
}

async fn release(id: &str) -> Option<Value> {
    let response = CLIENT
        .get(format!(
            "https://musicbrainz.org/ws/2/discid/{id}?fmt=json&inc=artist-credits+recordings"
        ))
        .header("user-agent", "Nerdflix/0.1 ( self-hosted )")
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let bytes = network::read(response, 4 << 20).await.ok()?;
    let found: Value = serde_json::from_slice(&bytes).ok()?;
    for release in list(&found["releases"]) {
        if let Some(medium) =
            list(&release["media"]).find(|row| list(&row["discs"]).any(|disc| disc["id"] == id))
        {
            let artist = credit(&release["artist-credit"]);
            let tracks:Vec<_>=list(&medium["tracks"]).map(|row|{
                let credit=credit(&row["artist-credit"]);
                json!({"n":row["position"],"title":row["title"],"artist":if credit.is_empty(){&artist}else{&credit}})
            }).collect();
            return Some(json!({"album":release["title"],"artist":artist,
                "year":release["date"].as_str().and_then(|value|value.get(..4)).unwrap_or(""),"tracks":tracks}));
        }
    }
    None
}

async fn read(device: &str) -> Option<Disc> {
    let mut cmd = cdparanoia();
    let probe = timeout(
        Duration::from_secs(30),
        cmd.args(["-Q", "-d", device])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let text = [probe.stdout, probe.stderr].concat();
    let toc = parse_toc(&String::from_utf8_lossy(&text))?;
    let id = id(&toc);
    let release = release(&id).await;
    Some(Disc { toc, id, release })
}

fn no_disc() -> Response {
    (
        StatusCode::UNPROCESSABLE_ENTITY,
        Json(json!({"error":"no audio disc found in the drive"})),
    )
        .into_response()
}

async fn disc(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
) -> ApiResult<Response> {
    library_only(p)?;
    let (_, device) = location()?;
    let Some(disc) = read(&device).await else {
        return Ok(no_disc());
    };
    Ok(Json(json!({"toc":disc.toc,"id":disc.id,"release":disc.release,"status":state.rip.status.lock().unwrap().clone()})).into_response())
}

fn safe(input: &str) -> String {
    let cleaned: String = input
        .chars()
        .map(|ch| {
            if ch.is_control() || "\\/:*?\"<>|".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let prefix = if cleaned.starts_with('.') { "_" } else { "" };
    let value: String = cleaned
        .trim_start_matches('.')
        .trim()
        .chars()
        .take(120)
        .collect();
    if value.is_empty() {
        "Unknown".into()
    } else {
        format!("{prefix}{value}")
    }
}

async fn start(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
) -> ApiResult<Response> {
    library_only(p)?;
    let (root, device) = location()?;
    let conflict = || {
        (
            StatusCode::CONFLICT,
            Json(json!({"error":"a rip is already running"})),
        )
            .into_response()
    };
    if state.rip.status.lock().unwrap().running {
        return Ok(conflict());
    }
    let Some(disc) = read(&device).await else {
        return Ok(no_disc());
    };
    let album = disc
        .release
        .as_ref()
        .and_then(|r| r["album"].as_str())
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("Disc {}", disc.id));
    let artist = disc
        .release
        .as_ref()
        .and_then(|r| r["artist"].as_str())
        .filter(|v| !v.is_empty())
        .unwrap_or("Unknown Artist");
    let dir = root.join(safe(artist)).join(safe(&album));
    let status = {
        let mut rt = state.rip.status.lock().unwrap();
        if rt.running {
            return Ok(conflict());
        }
        *rt = RipStatus {
            running: true,
            total: disc.toc.offsets.len(),
            dir: Some(dir.clone()),
            ..RipStatus::default()
        };
        rt.clone()
    };
    tokio::spawn(async move {
        let result = rip(&state, &device, &dir, &disc).await;
        let mut status = state.rip.status.lock().unwrap();
        status.running = false;
        status.error = result.err().map(str::to_owned);
    });
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"tracks":status.total,"status":status})),
    )
        .into_response())
}

async fn rip(state: &Shared, device: &str, dir: &Path, disc: &Disc) -> Result<(), &'static str> {
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|_| "could not create the album folder")?;
    let tmp = tempfile::Builder::new()
        .prefix("nerdflix-rip-")
        .tempdir()
        .map_err(|_| "could not create rip staging directory")?;
    let release = disc.release.as_ref().unwrap_or(&Value::Null);
    for track in 0..disc.toc.offsets.len() {
        let n = disc.toc.first + track as u32;
        let metadata = list(&release["tracks"]).find(|row| row["n"].as_u64() == Some(u64::from(n)));
        let title = metadata
            .and_then(|m| m["title"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("Track {n}"));
        let artist = metadata
            .and_then(|m| m["artist"].as_str())
            .or_else(|| release["artist"].as_str())
            .unwrap_or("");
        let album = release["album"].as_str().unwrap_or("");
        let year = release["year"].as_str().unwrap_or("");
        let wav = tmp.path().join("track.wav");
        let flac = tempfile::Builder::new()
            .prefix(".rip-")
            .suffix(".flac")
            .tempfile_in(dir)
            .map_err(|_| "could not create output track")?
            .into_temp_path();
        let mut read = cdparanoia();
        read.args(["-q", "-d", device, &n.to_string()]).arg(&wav);
        if !timeout(Duration::from_secs(900), read.status())
            .await
            .is_ok_and(|s| s.is_ok_and(|s| s.success()))
        {
            return Err("could not read the audio track");
        }
        let mut write = state.playback.ffmpeg();
        write
            .args(["-v", "error", "-nostdin", "-y", "-i"])
            .arg(&wav)
            .args([
                "-map_metadata",
                "-1",
                "-metadata",
                &format!("title={title}"),
                "-metadata",
                &format!("artist={artist}"),
                "-metadata",
                &format!("album={album}"),
                "-metadata",
                &format!("date={year}"),
                "-metadata",
                &format!("track={n}/{}", disc.toc.last),
                "-c:a",
                "flac",
            ])
            .arg(flac.as_os_str());
        if !timeout(Duration::from_secs(300), write.status())
            .await
            .is_ok_and(|s| s.is_ok_and(|s| s.success()))
        {
            return Err("could not encode the audio track");
        }
        let _ = tokio::fs::remove_file(wav).await;
        flac.persist(dir.join(format!("{n:02} {}.flac", safe(&title))))
            .map_err(|_| "could not save the audio track")?;
        state.rip.status.lock().unwrap().done += 1;
    }
    Ok(())
}

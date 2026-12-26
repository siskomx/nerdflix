use std::{
    collections::HashMap,
    fs, io,
    path::{MAIN_SEPARATOR, Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};

use axum::{
    Extension, Json,
    body::Body,
    extract::{Path as RoutePath, Query, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

use crate::{
    account::{library_only, profile_exists},
    auth::{Principal, now_ms},
    content::{self, Kind},
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
    playback::probe,
};

const CATEGORIES: &[&str] = &[
    "video",
    "audio",
    "books",
    "photos",
    "comics",
    "musicvideos",
    "homevideos",
    "games",
];
static EPISODE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:s([0-9]{1,2})e([0-9]{1,3})|([0-9]{1,2})x([0-9]{2,3}))$").unwrap()
});
static YEAR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\(?((?:19|20)[0-9]{2})\)?$").unwrap());
static TAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(480p|576p|720p|1080p|2160p|4k|uhd|hdr10?|dv|bluray|bdrip|brrip|webrip|web-?dl|web|hdtv|dvdrip|remux|x26[45]|h26[45]|hevc|avc|aac|ac3|eac3|dts|ddp?[0-9]*|flac|atmos|proper|repack|extended|unrated|internal)$").unwrap()
});

pub fn routes(api: &mut Api) {
    use Access::Adults;
    api.route("/scan", Method::POST, Adults, post(scan));
    api.route("/upload", Method::POST, Adults, post(upload));
    api.route("/library/issues", Method::GET, Adults, get(issues));
    api.route("/categories", Method::POST, Adults, post(add_category));
    api.route(
        "/categories/{id}",
        Method::DELETE,
        Adults,
        delete(remove_category),
    );
    api.route("/libraries", Method::POST, Adults, post(add_library));
    api.route(
        "/libraries/browse",
        Method::GET,
        Access::Profile,
        get(browse),
    );
    api.route(
        "/libraries/{id}",
        Method::PATCH,
        Adults,
        patch(update_library),
    );
    api.route(
        "/libraries/{id}",
        Method::DELETE,
        Adults,
        delete(remove_library),
    );
}

pub fn upload_name(raw: &str) -> Option<String> {
    let name = raw.rsplit(['/', '\\']).next()?.trim_end_matches([' ', '.']);
    let mut name: String = name
        .chars()
        .map(|ch| {
            if ch <= '\u{1f}' || "<>:\"|?*".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect::<String>()
        .trim()
        .chars()
        .take(200)
        .collect();
    if name.is_empty() || name.starts_with('.') || name.to_ascii_lowercase().ends_with(".part") {
        return None;
    }
    if cfg!(windows) {
        let stem = name.split('.').next()?.trim_end().to_ascii_uppercase();
        if ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
            || (stem.len() == 4
                && (stem.starts_with("COM") || stem.starts_with("LPT"))
                && stem.as_bytes()[3].is_ascii_digit())
        {
            name.insert(0, '_');
        }
    }
    Some(name)
}

/// A new file inside a library folder. Dropping `path` removes it.
pub struct Staged {
    pub file: tokio::fs::File,
    pub path: tempfile::TempPath,
    pub folder: PathBuf,
}

pub async fn stage(state: &Shared, library: i64) -> ApiResult<Staged> {
    let requested: String = with_db(state.clone(), move |db, _| {
        db.query_row(
            "SELECT path FROM libraries WHERE id = ?",
            [library],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("unknown library"))
    })
    .await?;
    let deny = || {
        ApiError::forbidden(
            "that library folder is read-only: pick a writable one (see docs/unraid.md, Uploads)",
        )
    };
    let (_, folder) = contained_dir(&state.media_root, &requested)
        .await
        .ok_or_else(deny)?;
    let temp_dir = folder.clone();
    let temp = tokio::task::spawn_blocking(move || {
        tempfile::Builder::new()
            .prefix(".upload-")
            .suffix(".part")
            .tempfile_in(temp_dir)
    })
    .await
    .map_err(ApiError::internal)?
    .map_err(|_| deny())?;
    let (file, path) = temp.into_parts();
    Ok(Staged {
        file: tokio::fs::File::from_std(file),
        path,
        folder,
    })
}

/// Gives a finished file its name, or the next free one like it. `keep` leaves the file where it
/// is when that fails, instead of removing it.
pub async fn place(
    mut staging: tempfile::TempPath,
    root: PathBuf,
    name: String,
    keep: bool,
) -> ApiResult<String> {
    tokio::task::spawn_blocking(move || {
        let (stem, ext) = name
            .rsplit_once('.')
            .map_or((name.as_str(), String::new()), |(stem, ext)| {
                (stem, format!(".{ext}"))
            });
        for index in 0..10_000 {
            let unique = if index == 0 {
                name.clone()
            } else {
                format!("{stem} ({index}){ext}")
            };
            match staging.persist_noclobber(root.join(&unique)) {
                Ok(()) => return Ok(unique),
                Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {
                    staging = error.path
                }
                Err(error) => {
                    let problem = ApiError::internal(&error);
                    if keep {
                        let _ = error.path.keep();
                    }
                    return Err(problem);
                }
            }
        }
        if keep {
            let _ = staging.keep();
        }
        Err(ApiError::bad("too many files with this name"))
    })
    .await
    .map_err(ApiError::internal)?
}

async fn upload(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(query): Query<HashMap<String, String>>,
    mut body: Body,
) -> ApiResult<Response> {
    use axum::body::HttpBody;
    library_only(p)?;
    let lib = query
        .get("library")
        .and_then(|id| id.parse::<i64>().ok())
        .ok_or_else(|| ApiError::not_found("unknown library"))?;
    let name = query
        .get("name")
        .and_then(|name| upload_name(name))
        .ok_or_else(|| ApiError::bad("bad file name"))?;
    let Staged {
        mut file,
        path,
        folder,
    } = stage(&state, lib).await?;
    let mut count = 0_u64;
    while let Some(frame) =
        std::future::poll_fn(|cx| std::pin::Pin::new(&mut body).poll_frame(cx)).await
    {
        let frame = frame.map_err(ApiError::internal)?;
        if let Ok(data) = frame.into_data() {
            count += data.len() as u64;
            if count > 200 * 1024_u64.pow(3) {
                return Ok((
                    StatusCode::PAYLOAD_TOO_LARGE,
                    Json(json!({ "error": "upload exceeds 200 GiB" })),
                )
                    .into_response());
            }
            file.write_all(&data).await.map_err(ApiError::internal)?;
        }
    }
    file.sync_all().await.map_err(ApiError::internal)?;
    drop(file);
    let final_name = place(path, folder, name, false).await?;
    Ok(Json(json!({ "ok": true, "name": final_name })).into_response())
}

pub fn normalize_title(value: &str) -> String {
    let clean: String = value
        .nfd()
        .filter(|ch| !is_combining_mark(*ch))
        .flat_map(char::to_lowercase)
        .map(|ch| {
            if ch.is_alphanumeric() || ch == '&' {
                ch
            } else {
                ' '
            }
        })
        .collect();
    let clean = clean.replace('&', " and ");
    let mut words: Vec<_> = clean.split_whitespace().collect();
    if words.len() > 1 && matches!(words[0], "the" | "a" | "an") {
        words.remove(0);
    }
    for word in words.iter_mut().skip(1) {
        *word = match *word {
            "ii" => "2",
            "iii" => "3",
            "iv" => "4",
            "v" => "5",
            "vi" => "6",
            "vii" => "7",
            "viii" => "8",
            "ix" => "9",
            "x" => "10",
            other => other,
        };
    }
    words.join(" ")
}

#[derive(Clone, Default)]
struct Parsed {
    title: String,
    year: Option<i64>,
    season: Option<i64>,
    episode: Option<i64>,
}

fn parse_name(stem: &str) -> Parsed {
    let mut out = Parsed::default();
    let clean = stem.replace(['.', '_'], " ");
    let mut title = Vec::new();
    let mut done = false;
    for (i, token) in clean.split_whitespace().enumerate() {
        if let Some(m) = EPISODE.captures(token) {
            let start = if m.get(1).is_some() { 1 } else { 3 };
            out.season = m[start].parse().ok();
            out.episode = m[start + 1].parse().ok();
            done = true;
        } else if let Some(m) = YEAR.captures(token).filter(|_| i > 0 && !done) {
            out.year = m[1].parse().ok();
            done = true;
        } else if i > 0 && TAG.is_match(token.split('-').next().unwrap_or("")) {
            done = true;
        } else if !done {
            title.push(token);
        }
    }
    out.title = if title.is_empty() {
        stem.into()
    } else {
        title.join(" ")
    };
    out
}

pub fn kind(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "mp4" | "mkv" | "m4v" | "avi" | "webm" | "mov" | "ts" | "m2ts" | "mts" => Some("video"),
        "flac" | "mp3" | "m4a" | "wav" | "ogg" | "opus" | "aac" | "m4b" => Some("audio"),
        _ => None,
    }
}

struct Scanned {
    path: String,
    kind: &'static str,
    bytes: i64,
    name: Parsed,
    artist: Option<String>,
    taken: Option<i64>,
}

fn inventory(root: &Path, category: &str) -> io::Result<Vec<Scanned>> {
    let mut dirs = vec![root.to_owned()];
    let mut results = Vec::new();
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let file_type = entry.file_type()?;
            let path = entry.path();
            if file_type.is_dir() {
                if !crate::trash::is_trash(&path) {
                    dirs.push(path);
                }
            } else if file_type.is_file() {
                let Some(kind) = kind(&path).filter(|kind| {
                    category.is_empty()
                        || *kind == category
                        || (matches!(category, "musicvideos" | "homevideos") && *kind == "video")
                }) else {
                    continue;
                };
                let (Some(path_str), Some(stem)) = (
                    path.to_str(),
                    path.file_stem().and_then(|name| name.to_str()),
                ) else {
                    continue;
                };
                let metadata = entry.metadata()?;
                let music_video = category == "musicvideos";
                let (artist, title) = if music_video {
                    stem.split_once(" - ")
                        .filter(|(artist, title)| !artist.is_empty() && !title.is_empty())
                        .map_or((None, stem), |(artist, title)| {
                            (Some(artist.trim().to_owned()), title)
                        })
                } else {
                    (None, stem)
                };
                let name = if kind == "video" && !music_video {
                    parse_name(stem)
                } else {
                    Parsed {
                        title: title.trim().into(),
                        ..Parsed::default()
                    }
                };
                let taken = if category == "homevideos" {
                    metadata
                        .modified()
                        .ok()
                        .map(|time| chrono::DateTime::<chrono::Utc>::from(time).timestamp_millis())
                } else {
                    None
                };
                results.push(Scanned {
                    path: path_str.into(),
                    kind,
                    bytes: metadata.len() as i64,
                    name,
                    artist,
                    taken,
                });
            }
        }
    }
    results.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(results)
}

pub fn index_media(db: &Connection, id: i64, key: &str) -> rusqlite::Result<()> {
    db.execute("DELETE FROM media_fts WHERE rowid = ?", [id])?;
    db.execute(
        "INSERT INTO media_fts (rowid, key) VALUES (?, ?)",
        params![id, key],
    )?;
    Ok(())
}

pub fn index_recording(tx: &rusqlite::Transaction<'_>, path: &Path, size: u64) -> ApiResult<()> {
    let title = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("Recording");
    let path = path
        .to_str()
        .ok_or_else(|| ApiError::bad("recording path is not UTF-8"))?;
    let parsed = parse_name(title);
    let key = normalize_title(&parsed.title);
    let id:i64=tx.query_row("INSERT INTO media (path,title,kind,size,year,season,episode,show_key,added_at)
        VALUES (?,?,'video',?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET size=excluded.size,missing=0 RETURNING id",
        params![path,parsed.title,size as i64,parsed.year,parsed.season,parsed.episode,key,now_ms()],|row|row.get(0))?;
    index_media(tx, id, &key)?;
    Ok(())
}

pub fn apply_edits(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "UPDATE media SET title = json_extract(meta, '$.title') WHERE kind = 'video' AND season IS NULL AND lib_type IS NULL
             AND tmdb_id > 0 AND json_valid(meta) AND json_extract(meta, '$.title') <> '' AND title <> json_extract(meta, '$.title');
         UPDATE media SET title = coalesce((SELECT title FROM media_edits WHERE media_id = media.id), title),
             year = coalesce((SELECT year FROM media_edits WHERE media_id = media.id), year),
             overview = coalesce((SELECT overview FROM media_edits WHERE media_id = media.id), overview),
             poster = coalesce((SELECT poster FROM media_edits WHERE media_id = media.id), poster),
             show_key = coalesce((SELECT show_key FROM media_edits WHERE media_id = media.id), show_key)
         WHERE id IN (SELECT media_id FROM media_edits);"
    )?;
    Ok(())
}

fn root_prefix(path: &str) -> String {
    if path.ends_with(MAIN_SEPARATOR) {
        path.into()
    } else {
        format!("{path}{MAIN_SEPARATOR}")
    }
}

fn scan_root(
    db: &mut Connection,
    path: &str,
    category: &str,
    files: &[Scanned],
) -> ApiResult<Result<(), String>> {
    let tx = db.transaction()?;
    let result = scan_root_transaction(&tx, path, category, files)?;
    if result.is_ok() {
        tx.commit()?;
    }
    Ok(result)
}

fn scan_root_transaction(
    tx: &rusqlite::Transaction<'_>,
    path: &str,
    category: &str,
    files: &[Scanned],
) -> ApiResult<Result<(), String>> {
    let prefix = root_prefix(path);
    let had: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM media WHERE missing = 0 AND substr(path, 1, length(?1)) = ?1)",
        [&prefix],
        |row| row.get(0),
    )?;
    if files.is_empty() && had {
        return Ok(Err(format!(
            "library root {path} looks empty or offline; keeping existing library"
        )));
    }
    tx.execute(
        "UPDATE media SET missing = 1 WHERE substr(path, 1, length(?1)) = ?1",
        [&prefix],
    )?;
    let lib_type = matches!(category, "musicvideos" | "homevideos").then_some(category);
    {
        let mut update = tx.prepare(
            "INSERT INTO media (path, title, kind, size, year, season, episode, show_key, added_at, lib_type, artist, taken)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(path) DO UPDATE SET size=excluded.size,
                 title=CASE WHEN media.kind='audio' AND media.probed=1 THEN media.title ELSE excluded.title END,
                 year=CASE WHEN media.kind='audio' AND media.probed=1 THEN media.year ELSE excluded.year END,
                 show_key=CASE WHEN media.kind='audio' AND media.probed=1 THEN media.show_key ELSE excluded.show_key END,
                 season=excluded.season, episode=excluded.episode, missing=0, lib_type=excluded.lib_type,
                 artist=CASE WHEN excluded.lib_type='musicvideos' THEN excluded.artist ELSE media.artist END,
                 taken=coalesce(excluded.taken,media.taken)
             RETURNING id, show_key"
        )?;
        for file in files {
            let key = normalize_title(&file.name.title);
            // A song that was read before keeps the title and year from its tags.
            let (id, key): (i64, String) = update.query_row(
                params![
                    file.path,
                    file.name.title,
                    file.kind,
                    file.bytes,
                    file.name.year,
                    file.name.season,
                    file.name.episode,
                    key,
                    now_ms(),
                    lib_type,
                    file.artist,
                    file.taken
                ],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            index_media(tx, id, &key)?;
        }
    }
    apply_edits(tx)?;
    Ok(Ok(()))
}

pub(crate) async fn refresh_documents(
    state: &Shared,
    source: String,
    name: String,
) -> ApiResult<usize> {
    let _guard = state.scan_lock.lock().await;
    let provider = state.storage.clone().ok_or_else(ApiError::missing)?;
    let source_for_list = source.clone();
    let entries = tokio::task::spawn_blocking(move || provider.list(&source_for_list))
        .await
        .map_err(|_| ApiError::missing())?
        .map_err(|_| ApiError::missing())?;
    apply_documents(state, source, name, entries).await
}

pub(crate) async fn apply_documents(
    state: &Shared,
    source: String,
    name: String,
    entries: Vec<crate::StorageItem>,
) -> ApiResult<usize> {
    let root = crate::storage::source_path(&source);
    let files = entries
        .into_iter()
        .filter_map(|entry| {
            let visible = Path::new(&entry.name);
            let kind = kind(visible)?;
            let extension = visible.extension()?.to_str()?.to_ascii_lowercase();
            let path = crate::storage::document_path(&source, &entry.key, &extension);
            let file = Scanned {
                path,
                kind,
                bytes: i64::try_from(entry.length).ok()?,
                name: parse_name(visible.file_stem()?.to_str()?),
                artist: None,
                taken: None,
            };
            Some((
                file,
                entry.key,
                entry
                    .duration
                    .filter(|time| time.is_finite() && *time > 0.0),
            ))
        })
        .collect::<Vec<_>>();
    let count = files.len();
    with_db(state.clone(), move |db, _| {
        let tx = db.transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO libraries (name,path) VALUES (?1,?2)",
            params![name, root],
        )?;
        let inventory = files
            .iter()
            .map(|(file, _, _)| Scanned {
                path: file.path.clone(),
                kind: file.kind,
                bytes: file.bytes,
                name: file.name.clone(),
                artist: None,
                taken: None,
            })
            .collect::<Vec<_>>();
        scan_root_transaction(&tx, &root, "", &inventory)?
            .map_err(|_| ApiError::forbidden("Document source is empty or offline"))?;
        tx.execute("DELETE FROM host_documents WHERE source=?1", [&source])?;
        for (file, key, duration) in files {
            tx.execute(
                "INSERT INTO host_documents(path,source,provider_key) VALUES (?1,?2,?3)",
                params![file.path, source, key],
            )?;
            if let Some(duration) = duration {
                tx.execute(
                    "UPDATE media SET duration=?1,probed=1 WHERE path=?2",
                    params![duration, file.path],
                )?;
            }
        }
        tx.commit()?;
        Ok(count)
    })
    .await
}

type ScanResult = ApiResult<(StatusCode, Json<Value>)>;
type ScanReceiver = tokio::sync::watch::Receiver<Option<ScanResult>>;

#[derive(Default)]
pub struct Scans(tokio::sync::Mutex<Option<ScanReceiver>>);

impl Scans {
    // Share the job even if the client that started it disconnects. The separate
    // scan_lock still serializes changes to library files with the inventory.
    async fn run(&self, job: impl Future<Output = ScanResult> + Send + 'static) -> ScanResult {
        let mut current = self.0.lock().await;
        let mut rx = match current.as_ref() {
            Some(rx) if rx.has_changed().is_ok() && rx.borrow().is_none() => rx.clone(),
            _ => {
                let (tx, rx) = tokio::sync::watch::channel(None);
                *current = Some(rx.clone());
                tokio::spawn(async move {
                    tx.send_replace(Some(job.await));
                });
                rx
            }
        };
        drop(current);
        rx.wait_for(Option::is_some)
            .await
            .map_err(ApiError::internal)?
            .clone()
            .expect("waited for scan result")
    }
}

async fn scan(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
) -> ScanResult {
    library_only(principal)?;
    if state.capabilities.embedded() {
        return scan_once(state).await;
    }
    rescan(&state).await
}

#[tokio::test]
async fn simultaneous_scans_share_a_result_but_later_requests_rescan() {
    let scans = Scans::default();
    let (release, wait) = tokio::sync::oneshot::channel();
    let first = scans.run(async move {
        wait.await.unwrap();
        Ok((StatusCode::OK, Json(json!(42))))
    });
    let second = scans.run(async { panic!("duplicate scan") });
    let (a, b, _) = tokio::join!(biased; first, second, async { release.send(()).unwrap() });
    assert_eq!(a.unwrap().1.0, json!(42));
    assert_eq!(b.unwrap().1.0, json!(42));
    let next = scans
        .run(async { Ok((StatusCode::OK, Json(json!(43)))) })
        .await;
    assert_eq!(next.unwrap().1.0, json!(43));
}

pub async fn rescan(state: &Shared) -> ScanResult {
    state.scans.run(scan_once(state.clone())).await
}

async fn scan_once(state: Shared) -> ScanResult {
    let _guard = state.scan_lock.lock().await;
    let roots_sql = "SELECT l.name, l.path, c.type FROM libraries l LEFT JOIN categories c ON c.id = l.category_id ORDER BY l.id";
    let (last_id, libs) = with_db(state.clone(), move |db, _| {
        let last_id = db.query_row("SELECT coalesce(max(id), 0) FROM media", [], |row| {
            row.get::<_, i64>(0)
        })?;
        Ok((last_id, rows(db, roots_sql, [])?))
    })
    .await?;
    let mut libs = libs;
    if libs.is_empty() || state.capabilities.embedded() {
        let root = state.media_root.clone();
        let canonical = tokio::task::spawn_blocking(move || canonical_dir(Path::new(&root)).ok())
            .await
            .map_err(ApiError::internal)?;
        if let Some(root) = canonical {
            libs = with_db(state.clone(), move |db, _| {
                db.execute("INSERT OR IGNORE INTO libraries (name, path, category_id) VALUES ('Library', ?, NULL)", [root.to_string_lossy()])?;
                Ok(rows(db, roots_sql, [])?)
            }).await?;
        }
    }
    let mut offline = Vec::new();
    let mut first_error = None;
    let mut scanned = 0;
    let mut books = 0;
    let mut photos = 0;
    let mut comics = 0;
    let mut games = 0;
    for library in &libs {
        if library["path"]
            .as_str()
            .is_some_and(|path| crate::storage::is_document(Path::new(path)))
        {
            continue;
        }
        let name = library["name"].as_str().unwrap_or("").to_owned();
        let path = library["path"].as_str().unwrap_or("").to_owned();
        let kind = library["type"].as_str().unwrap_or("").to_owned();
        let secondary = match kind.as_str() {
            "photos" => Some(Kind::Photos),
            "comics" => Some(Kind::Comics),
            "games" => Some(Kind::Games),
            _ => None,
        };
        if let Some(kind) = secondary {
            let root = PathBuf::from(&path);
            match tokio::task::spawn_blocking(move || content::inventory(&root, kind))
                .await
                .map_err(ApiError::internal)?
            {
                Ok(files) => {
                    let count = files.len();
                    with_db(state.clone(), move |db, _| {
                        Ok(content::store(db, &root_prefix(&path), kind, &files)?)
                    })
                    .await?;
                    match kind {
                        Kind::Photos => photos += count,
                        Kind::Comics => comics += count,
                        Kind::Games => games += count,
                    }
                }
                Err(error) => {
                    offline.push(name);
                    first_error.get_or_insert_with(|| format!("{path}: {error}"));
                }
            }
            continue;
        }
        if kind.is_empty() || kind == "books" {
            let root = PathBuf::from(&path);
            let prefix = root_prefix(&path);
            match tokio::task::spawn_blocking(move || crate::books::inventory(&root))
                .await
                .map_err(ApiError::internal)?
            {
                Ok(files) => {
                    books += files.len();
                    with_db(state.clone(), move |db, _| {
                        Ok(crate::books::store(db, &prefix, &files)?)
                    })
                    .await?;
                }
                Err(error) => {
                    offline.push(name);
                    first_error.get_or_insert_with(|| format!("{path}: {error}"));
                    continue;
                }
            }
        }
        if kind == "books" {
            continue;
        }
        let path_for_read = path.clone();
        let kind_for_read = kind.clone();
        let result = tokio::task::spawn_blocking(move || {
            inventory(Path::new(&path_for_read), &kind_for_read)
        })
        .await
        .map_err(ApiError::internal)?;
        let result = match result {
            Ok(files) => {
                with_db(state.clone(), move |db, _| {
                    let count = files.len();
                    Ok(scan_root(db, &path, &kind, &files)?.map(|()| count))
                })
                .await?
            }
            Err(error) => Err(format!("{path}: {error}")),
        };
        match result {
            Ok(count) => scanned += count,
            Err(error) => {
                offline.push(name);
                first_error.get_or_insert(error);
            }
        }
    }
    if !libs.is_empty() && offline.len() == libs.len() {
        return Ok((
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": first_error })),
        ));
    }
    let (added, pending, partials) = with_db(state.clone(), move |db, _| {
        let added = rows(
            db,
            "SELECT id,title,kind FROM media WHERE id > ? AND missing = 0 ORDER BY id LIMIT 50",
            [last_id],
        )?;
        Ok((
            added,
            rows(
                db,
                "SELECT * FROM media WHERE missing = 0 AND probed = 0 ORDER BY id LIMIT 500",
                [],
            )?,
            rows(
                db,
                "SELECT id,path FROM media WHERE missing = 0 AND probed = 1 AND partial = -1 ORDER BY id LIMIT 500",
                [],
            )?,
        ))
    })
    .await?;
    let added_count = added.len();
    if !added.is_empty() && state.capabilities.platform_helpers {
        crate::webhooks::emit(state.clone(), "item.added", json!({"items":added}));
    }
    for row in partials {
        if let Some(path) = row["path"].as_str() {
            let partial = crate::playback::is_partial(Path::new(path)).await;
            with_db(state.clone(), move |db, _| {
                db.execute(
                    "UPDATE media SET partial=? WHERE id=? AND path=? AND partial=-1",
                    params![partial, row["id"].as_i64(), row["path"].as_str()],
                )?;
                Ok(())
            })
            .await?;
        }
    }
    let mut probed = 0;
    // A desktop host answers its scan at once and reads each file when it is first played.
    let probe_now = state.capabilities.transcode && !state.capabilities.embedded();
    for row in pending.into_iter().filter(|_| probe_now) {
        if let Some(path) = row["path"].as_str().map(PathBuf::from) {
            if probe(state.clone(), row, &path).await?["probed"] != 1 {
                break;
            }
            probed += 1;
        }
    }
    Ok((
        StatusCode::OK,
        Json(
            json!({ "added": added_count, "scanned": scanned, "probed": probed, "offline": offline,
            "books": books, "photos": photos, "comics": comics, "games": games }),
        ),
    ))
}

async fn issues(State(state): State<Shared>) -> ApiResult {
    with_db(state, |db, _| Ok(Json(json!(rows(db,
        "SELECT id, title, path, CASE WHEN missing = 1 THEN 'offline' WHEN probed = 1 AND duration IS NULL THEN 'unreadable'
            WHEN partial = 1 THEN 'partial' ELSE 'unmatched' END AS kind FROM media
         WHERE missing = 1 OR (probed = 1 AND duration IS NULL) OR partial = 1 OR
             (kind = 'video' AND lib_type IS NULL AND (tmdb_id IS NULL OR (tmdb_id = 0 AND season IS NULL)))
         ORDER BY CASE WHEN missing = 1 THEN 0 WHEN probed = 1 AND duration IS NULL THEN 1 WHEN partial = 1 THEN 2 ELSE 3 END, title LIMIT 500", [])?)))).await
}

fn canonical_dir(path: &Path) -> io::Result<PathBuf> {
    let path = dunce::canonicalize(path)?;
    if path.is_dir() {
        Ok(path)
    } else {
        Err(io::Error::from(io::ErrorKind::NotADirectory))
    }
}

async fn contained_dir(root: &str, requested: &str) -> Option<(PathBuf, PathBuf)> {
    let root = PathBuf::from(root);
    let requested = PathBuf::from(requested);
    tokio::time::timeout(
        Duration::from_secs(5),
        tokio::task::spawn_blocking(move || {
            let root = canonical_dir(&root).ok()?;
            let full = canonical_dir(&root.join(requested)).ok()?;
            full.starts_with(&root).then_some((root, full))
        }),
    )
    .await
    .ok()?
    .ok()?
}

pub async fn library_dir(state: &Shared, requested: &str) -> Option<(PathBuf, PathBuf)> {
    if let Some(folder) = contained_dir(&state.media_root, requested).await {
        return Some(folder);
    }
    if !Path::new(requested).is_absolute() {
        return None;
    }
    contained_dir(state.mounts.dir.as_deref()?.to_str()?, requested).await
}

fn trimmed(value: &Value, max: usize) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(max).collect())
}

fn optional_id(value: &Value) -> Result<Option<i64>, ()> {
    if value.is_null() {
        Ok(None)
    } else {
        value
            .as_i64()
            .or_else(|| value.as_str()?.trim().parse().ok())
            .map(Some)
            .ok_or(())
    }
}

async fn add_category(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let name = trimmed(&body["name"], 40).ok_or_else(|| ApiError::bad("name required"))?;
    let kind = body["type"]
        .as_str()
        .filter(|kind| CATEGORIES.contains(kind))
        .ok_or_else(|| ApiError::bad(format!("type must be one of: {}", CATEGORIES.join(", "))))?
        .to_owned();
    with_db(state, move |db, _| {
        if db.execute(
            "INSERT OR IGNORE INTO categories (name, type) VALUES (?, ?)",
            params![name, kind],
        )? == 0
        {
            return Err(ApiError::bad("a category with that name exists"));
        }
        Ok(Json(
            json!({ "id": db.last_insert_rowid(), "name": name, "type": kind }),
        ))
    })
    .await
}

async fn remove_category(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult {
    library_only(p)?;
    with_db(state, move |db, _| {
        if db.execute("DELETE FROM categories WHERE id = ?", [id])? == 0 {
            return Err(ApiError::missing());
        }
        Ok(ok())
    })
    .await
}

async fn browse(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(filter): Query<HashMap<String, String>>,
) -> ApiResult {
    library_only(p)?;
    let fail = || ApiError::bad("path must be inside the media root");
    let (root, folder) = library_dir(&state, filter.get("path").map_or("", String::as_str))
        .await
        .ok_or_else(fail)?;
    let mut entries = tokio::time::timeout(Duration::from_secs(5), tokio::fs::read_dir(&folder))
        .await
        .map_err(|_| fail())?
        .map_err(|_| fail())?;
    let mut dirs = Vec::new();
    while let Some(entry) = entries.next_entry().await.map_err(|_| fail())? {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with('.') && entry.file_type().await.is_ok_and(|kind| kind.is_dir()) {
            dirs.push(name);
        }
    }
    dirs.sort_by_key(|dir| dir.to_lowercase());
    Ok(Json(
        json!({ "path": folder, "parent": (folder != root).then(|| folder.parent()).flatten(), "dirs": dirs }),
    ))
}

fn category_exists(db: &Connection, id: i64) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM categories WHERE id = ?)",
        [id],
        |row| row.get(0),
    )
}

async fn add_library(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let fail = || ApiError::bad("path must be an existing folder inside the media root");
    let path = body["path"]
        .as_str()
        .filter(|path| !path.is_empty())
        .ok_or_else(fail)?;
    let (_, path) = library_dir(&state, path).await.ok_or_else(fail)?;
    let name = trimmed(&body["name"], 60).unwrap_or_else(|| {
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("Library")
            .chars()
            .take(60)
            .collect()
    });
    let path = path.to_str().ok_or_else(fail)?.to_owned();
    let cat = optional_id(&body["categoryId"]).map_err(|_| ApiError::bad("unknown category"))?;
    with_db(state, move |db, _| {
        if let Some(cat) = cat
            && !category_exists(db, cat)? { return Err(ApiError::bad("unknown category")); }
        if db.execute("INSERT OR IGNORE INTO libraries (name, path, category_id) VALUES (?, ?, ?)", params![name, path, cat])? == 0 {
            return Err(ApiError::bad("that folder is already a library"));
        }
        Ok(Json(json!({ "id": db.last_insert_rowid(), "name": name, "path": path, "categoryId": cat, "ownerProfile": null })))
    }).await
}

async fn update_library(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    with_db(state, move |db, _| {
        let tx = db.transaction()?;
        if let Some(name) = body.get("name") {
            let name = trimmed(name, 60).ok_or_else(ApiError::missing)?;
            if tx.execute(
                "UPDATE libraries SET name = ? WHERE id = ?",
                params![name, id],
            )? == 0
            {
                return Err(ApiError::missing());
            }
        }
        for (key, column, check) in [
            (
                "categoryId",
                "category_id",
                category_exists as fn(&Connection, i64) -> rusqlite::Result<bool>,
            ),
            ("ownerProfile", "owner_profile", profile_exists),
        ] {
            if let Some(value) = body.get(key) {
                let value = optional_id(value).map_err(|_| ApiError::missing())?;
                if let Some(value) = value
                    && !check(&tx, value)?
                {
                    return Err(ApiError::missing());
                }
                if tx.execute(
                    &format!("UPDATE libraries SET {column} = ? WHERE id = ?"),
                    params![value, id],
                )? == 0
                {
                    return Err(ApiError::missing());
                }
            }
        }
        tx.commit()?;
        Ok(ok())
    })
    .await
}

async fn remove_library(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult {
    library_only(p)?;
    let _guard = state.scan_lock.lock().await;
    with_db(state.clone(), move |db, _| {
        let tx = db.transaction()?;
        let path: String = tx
            .query_row("SELECT path FROM libraries WHERE id = ?", [id], |row| {
                row.get(0)
            })
            .optional()?
            .ok_or_else(ApiError::missing)?;
        let prefix = root_prefix(&path);
        tx.execute("DELETE FROM libraries WHERE id = ?", [id])?;
        // SQLite can reuse this ID, so do not leave it on any profile's list.
        tx.execute(
            "UPDATE profiles SET library_ids = (SELECT json_group_array(value) FROM json_each(library_ids)
             WHERE value <> ?) WHERE library_ids IS NOT NULL",
            [id],
        )?;
        for table in ["media", "books", "photos", "comics", "games"] {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name = ?)",
                [table],
                |row| row.get(0),
            )?;
            if exists {
                tx.execute(
                    &format!(
                        "UPDATE {table} SET missing = 1 WHERE substr(path, 1, length(?1)) = ?1"
                    ),
                    [&prefix],
                )?;
            }
        }
        tx.commit()?;
        Ok(ok())
    })
    .await
}

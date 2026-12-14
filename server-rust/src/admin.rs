use std::{
    env, fs, io,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};

use axum::{
    Extension, Json,
    extract::{Path as RoutePath, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use regex::Regex;
use rusqlite::Connection;
use serde_json::{Value, json};

use crate::{
    account::{admin_only, library_only},
    auth::Principal,
    db::{set_setting, setting},
    http::{Access, Api, ApiError, ApiResult, AppState, Shared, local_file, with_db},
};

const CACHE_DIRS: [&str; 3] = ["img", "subs", "art"];
static IMAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{5,64}\.(jpg|jpeg|png)$").unwrap());
static TMDB_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_.-]{16,}$").unwrap());
static DNS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:[0-9a-f]{6}|https://[a-z0-9_.-]+(?:/[a-z0-9_./-]*)?)$").unwrap()
});
static SNAPSHOT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^library-[0-9]{4}-[0-9]{2}-[0-9]{2}\.db$").unwrap());
pub static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()
        .expect("building the image HTTP client")
});

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile, Public};
    api.route("/img/{size}/{file}", Method::GET, Public, get(image));
    api.route("/storage", Method::GET, Profile, get(storage));
    api.route("/cache/clear", Method::POST, Adults, post(clear_cache));
    api.route("/keys", Method::GET, Profile, get(keys));
    api.route("/keys", Method::PUT, Adults, put(update_keys));
    api.route("/dns", Method::GET, Profile, get(dns));
    api.route("/dns", Method::PUT, Adults, put(update_dns));
    for (slug, file, access) in [
        ("tv", "tv.apk", Profile),
        ("desktop", "desktop.exe", Public),
        ("phone", "phone.apk", Public),
    ] {
        api.route(
            &format!("/app/{slug}"),
            Method::GET,
            access,
            get(move |State(state): State<Shared>| app_manifest(state, slug)),
        );
        api.route(
            &format!("/app/{file}"),
            Method::GET,
            access,
            get(move |State(state): State<Shared>| app_binary(state, file)),
        );
    }
}

async fn app_manifest(state: Shared, name: &str) -> ApiResult {
    let not_found = || {
        ApiError::not_found(format!(
            "no {} app published",
            if name == "tv" { "TV" } else { name }
        ))
    };
    let bytes = tokio::fs::read(state.data_dir.join("apps").join(format!("{name}.json")))
        .await
        .map_err(|_| not_found())?;
    let manifest: Value = serde_json::from_slice(&bytes).map_err(|_| not_found())?;
    Ok(Json(manifest))
}

async fn app_binary(state: Shared, file: &str) -> ApiResult<Response> {
    let kind = if file.ends_with(".apk") {
        "application/vnd.android.package-archive"
    } else {
        "application/vnd.microsoft.portable-executable"
    };
    local_file(&state.data_dir.join("apps").join(file), kind).await
}

pub fn disk(path: &Path) -> Option<(u64, u64)> {
    // On Windows fs2 can report volume statistics for a missing path.
    #[cfg(windows)]
    std::fs::metadata(path).ok()?;
    let stats = fs2::statvfs(path).ok()?;
    Some((stats.total_space(), stats.available_space()))
}

fn space(path: &Path) -> Value {
    let Some((total, free)) = disk(path) else {
        return Value::Null;
    };
    let percent = if total == 0 {
        0
    } else {
        ((1.0 - free as f64 / total as f64) * 100.0).round() as i64
    };
    json!({ "path": path, "totalGb": (total as f64 / 1e8).round() / 10.0, "freeGb": (free as f64 / 1e8).round() / 10.0, "usedPct": percent })
}

async fn storage(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
) -> ApiResult {
    library_only(principal)?;
    let data = state.data_dir.clone();
    let media = PathBuf::from(&state.media_root);
    let backup = with_db(state, |db, _| Ok(setting(db, "backup_last")?)).await?;
    tokio::task::spawn_blocking(move || {
        Ok(Json(
            json!({ "data": space(&data), "media": space(&media), "backup": backup }),
        ))
    })
    .await
    .map_err(ApiError::internal)?
}

pub fn start_backups(state: &Shared) -> Vec<tokio::task::JoinHandle<()>> {
    let mut tasks = Vec::new();
    if let Ok(target) = env::var("HEARTBEAT_URL")
        && let Ok(url) = crate::network::http_url(&target)
    {
        let heartbeat = std::sync::Arc::downgrade(state);
        tasks.push(tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(300));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                let Some(state) = heartbeat.upgrade() else {
                    break;
                };
                if with_db(state, |db, _| {
                    Ok(db.query_row("SELECT 1", [], |r| r.get::<_, i64>(0))? == 1)
                })
                .await
                .is_ok_and(|valid| valid)
                {
                    let _ = CLIENT.get(url.clone()).send().await;
                }
            }
        }));
    }
    let state = std::sync::Arc::downgrade(state);
    tasks.push(tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(3600));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let Some(state) = state.upgrade() else { break };
            if let Err(error) = run_backup(state).await {
                eprintln!("database backup failed: {error}");
            }
        }
    }));
    tasks
}

async fn run_backup(state: Shared) -> anyhow::Result<()> {
    let copied = env::var_os("BACKUP_COPY_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let put = env::var("BACKUP_PUT_URL")
        .ok()
        .filter(|value| !value.is_empty());
    let offsite = copied.is_some() || put.is_some();
    let backup_state = state.clone();
    let Some(path) =
        tokio::task::spawn_blocking(move || backup_if_due(&backup_state, offsite)).await??
    else {
        return Ok(());
    };
    let copy = async {
        let Some(dir) = copied else {
            return Ok::<_, anyhow::Error>(false);
        };
        let source = path.clone();
        tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
            fs::create_dir_all(&dir)?;
            let staging = tempfile::Builder::new()
                .prefix("snapshot-")
                .tempdir_in(&dir)?;
            let file = source
                .file_name()
                .ok_or_else(|| anyhow::anyhow!("missing snapshot name"))?;
            let temp = staging.path().join(file);
            fs::copy(&source, &temp)?;
            fs::rename(temp, dir.join(file))?;
            prune_backups(&dir)
        })
        .await??;
        Ok(true)
    };
    let upload = async {
        let Some(raw) = put else {
            return Ok::<_, anyhow::Error>(false);
        };
        use percent_encoding::percent_decode_str;
        let mut url =
            url::Url::parse(&raw).map_err(|_| anyhow::anyhow!("invalid backup PUT URL"))?;
        if !matches!(url.scheme(), "http" | "https") {
            anyhow::bail!("invalid backup PUT URL");
        }
        let file = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| anyhow::anyhow!("invalid snapshot filename"))?;
        url.path_segments_mut()
            .map_err(|_| anyhow::anyhow!("invalid backup PUT URL"))?
            .pop_if_empty()
            .push(file);
        let user = percent_decode_str(url.username())
            .decode_utf8_lossy()
            .into_owned();
        let password = percent_decode_str(url.password().unwrap_or(""))
            .decode_utf8_lossy()
            .into_owned();
        let _ = url.set_username("");
        let _ = url.set_password(None);
        let file = tokio::fs::File::open(&path).await?;
        let len = file.metadata().await?.len();
        let req = CLIENT
            .put(url)
            .header("content-type", "application/octet-stream")
            .header("content-length", len)
            .timeout(Duration::from_secs(600))
            .body(reqwest::Body::wrap_stream(
                tokio_util::io::ReaderStream::new(file),
            ));
        let req = if user.is_empty() {
            req
        } else {
            req.basic_auth(user, Some(password))
        };
        let response = req
            .send()
            .await
            .map_err(|_| anyhow::anyhow!("backup upload failed"))?;
        if !response.status().is_success() {
            anyhow::bail!("upload failed: HTTP {}", response.status().as_u16());
        }
        Ok(true)
    };
    let (copy_result, upload_result) = tokio::join!(copy, upload);
    let mut destinations = Vec::new();
    let mut errors = Vec::new();
    for (target, result) in [("dir", copy_result), ("put", upload_result)] {
        match result {
            Ok(true) => destinations.push(target),
            Ok(false) => {}
            Err(error) => errors.push(format!("{target}: {error}")),
        }
    }
    let result = if errors.is_empty() {
        Ok(destinations)
    } else {
        let mut message = errors.join("; ");
        if !destinations.is_empty() {
            message.push_str(&format!("; copied offsite {}", destinations.join(",")));
        }
        Err(anyhow::anyhow!(message))
    };
    let stamp = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let status = match &result {
        Ok(targets) if !targets.is_empty() => format!("ok {stamp} + offsite {}", targets.join(",")),
        Ok(_) => format!("ok {stamp} (local only)"),
        Err(error) => format!("FAILED {stamp}: {error}"),
    };
    with_db(state, move |db, _| {
        Ok(set_setting(db, "backup_last", &status)?)
    })
    .await
    .map_err(|_| anyhow::anyhow!("could not store backup status"))?;
    result.map(|_| ())
}

fn backup_if_due(state: &AppState, offsite: bool) -> anyhow::Result<Option<PathBuf>> {
    let primary = state
        .db
        .lock()
        .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
    // VACUUM INTO can take minutes on a NAS. Release the request connection
    // before filesystem work and read the WAL snapshot on a separate handle.
    let Some(path) = primary.path().filter(|p| !p.is_empty()).map(PathBuf::from) else {
        return Ok(None);
    };
    drop(primary);
    let lock = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    lock.busy_timeout(Duration::from_secs(10))?;
    let now = chrono::Utc::now();
    let date = now.format("%Y-%m-%d");
    let dir = state.data_dir.join("backups");
    let destination = dir.join(format!("library-{date}.db"));
    let already_exists = destination.exists();
    let status = setting(&lock, "backup_last")?.unwrap_or_default();
    if already_exists
        && (!offsite || (status.starts_with(&format!("ok {date}")) && status.contains("+ offsite")))
    {
        return Ok(None);
    }
    if !already_exists && let Err(error) = backup_db(&lock, &dir, &destination) {
        set_setting(
            &lock,
            "backup_last",
            &format!("FAILED {}: {error}", now.to_rfc3339()),
        )?;
        return Err(error);
    }
    Ok(Some(destination))
}

fn backup_db(db: &Connection, dir: &Path, destination: &Path) -> anyhow::Result<()> {
    fs::create_dir_all(dir)?;
    let temp = tempfile::Builder::new()
        .prefix("snapshot-")
        .tempdir_in(dir)?;
    let staging = temp.path().join("library.db");
    db.execute(
        "VACUUM INTO ?",
        [staging
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("backup path is not UTF-8"))?],
    )?;
    fs::rename(&staging, destination)?;
    prune_backups(dir)
}

fn prune_backups(dir: &Path) -> anyhow::Result<()> {
    let mut backups: Vec<_> = fs::read_dir(dir)?
        .filter_map(Result::ok)
        .filter(|entry| {
            SNAPSHOT.is_match(&entry.file_name().to_string_lossy())
                && entry.file_type().is_ok_and(|kind| kind.is_file())
        })
        .map(|entry| entry.path())
        .collect();
    backups.sort();
    let excess = backups.len().saturating_sub(7);
    for old in backups.into_iter().take(excess) {
        fs::remove_file(old)?;
    }
    Ok(())
}

async fn clear_cache(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
) -> ApiResult {
    admin_only(principal)?;
    let dir = state.data_dir.clone();
    tokio::task::spawn_blocking(move || {
        let mut removed = 0;
        for sub in CACHE_DIRS {
            let entries = match fs::read_dir(dir.join(sub)) {
                Ok(entries) => entries,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(ApiError::internal(error)),
            };
            for entry in entries {
                let entry = entry.map_err(ApiError::internal)?;
                if entry.file_type().map_err(ApiError::internal)?.is_dir() {
                    fs::remove_dir_all(entry.path()).map_err(ApiError::internal)?;
                } else {
                    fs::remove_file(entry.path()).map_err(ApiError::internal)?;
                }
                removed += 1;
            }
        }
        Ok(Json(json!({ "removed": removed })))
    })
    .await
    .map_err(ApiError::internal)?
}

fn key_status(db: &Connection) -> ApiResult<&'static str> {
    if env::var("TMDB_API_KEY").is_ok_and(|value| !value.is_empty()) {
        Ok("env")
    } else if setting(db, "tmdb_api_key")?.is_some_and(|value| !value.is_empty()) {
        Ok("saved")
    } else {
        Ok("")
    }
}

async fn keys(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    with_db(state, |db, _| Ok(Json(json!({ "tmdb": key_status(db)? })))).await
}

async fn update_keys(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(p)?;
    let fail = || ApiError::bad("that does not look like a TMDB API key or read token");
    let body = body.map_or(Value::Null, |Json(body)| body);
    let key = match body.get("tmdbKey") {
        Some(Value::Null) => "",
        Some(Value::String(value)) if TMDB_KEY.is_match(value.trim()) => value.trim(),
        _ => return Err(fail()),
    }
    .to_owned();
    with_db(state, move |db, _| {
        set_setting(db, "tmdb_api_key", &key)?;
        Ok(Json(json!({ "tmdb": key_status(db)? })))
    })
    .await
}

async fn dns(State(state): State<Shared>) -> ApiResult {
    with_db(state, |db, _| {
        Ok(Json(
            json!({ "id": setting(db, "dns_filter")?.unwrap_or_default() }),
        ))
    })
    .await
}

async fn update_dns(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let id = body["id"].as_str().map(str::to_owned).unwrap_or_else(|| {
        if body["id"].is_null() {
            String::new()
        } else {
            body["id"].to_string()
        }
    });
    let id = id.trim().to_ascii_lowercase();
    if !id.is_empty() && !DNS.is_match(&id) {
        return Err(ApiError::bad(
            "enter a NextDNS id (6 characters) or an https DNS-over-HTTPS address",
        ));
    }
    with_db(state, move |db, _| {
        set_setting(db, "dns_filter", &id)?;
        Ok(Json(json!({ "id": id })))
    })
    .await
}

async fn image(
    State(state): State<Shared>,
    RoutePath((size, name)): RoutePath<(String, String)>,
) -> ApiResult<Response> {
    const SIZES: &[&str] = &[
        "w92", "w154", "w185", "w300", "w342", "w500", "w780", "w1280", "h632", "original",
    ];
    if !SIZES.contains(&size.as_str()) || !IMAGE.is_match(&name) {
        return Ok(StatusCode::BAD_REQUEST.into_response());
    }
    let cache = state.data_dir.join("img");
    let path = cache.join(format!("{size}-{name}"));
    let bytes = match tokio::fs::read(&path).await {
        Ok(bytes) => bytes,
        Err(_) => {
            let Some(bytes) = fetch_image(&size, &name).await else {
                return Err(ApiError::missing());
            };
            if tokio::fs::create_dir_all(&cache).await.is_ok() {
                let temp = cache.join(format!("{}.tmp", hex::encode(rand::random::<[u8; 16]>())));
                if tokio::fs::write(&temp, &bytes).await.is_ok()
                    && tokio::fs::rename(&temp, path).await.is_err()
                {
                    let _ = tokio::fs::remove_file(temp).await;
                }
            }
            bytes
        }
    };
    let kind = if name.ends_with(".png") {
        "image/png"
    } else {
        "image/jpeg"
    };
    Ok((
        [
            ("content-type", kind),
            ("cache-control", "public, max-age=31536000, immutable"),
        ],
        bytes,
    )
        .into_response())
}

async fn fetch_image(size: &str, name: &str) -> Option<Vec<u8>> {
    let mut response = CLIENT
        .get(format!("https://image.tmdb.org/t/p/{size}/{name}"))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let mut image = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if image.len() + chunk.len() > 32 << 20 {
            return None;
        }
        image.extend(chunk);
    }
    (!image.is_empty()).then_some(image)
}

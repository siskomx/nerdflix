use std::{
    path::{Path as FsPath, PathBuf},
    process::Stdio,
    time::Duration,
};

use axum::{
    Extension, Json,
    extract::{Path, Query, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use nerdflix_library_core::media_decisions::mirror_order;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::{process::Command, sync::Semaphore};
use url::Url;

use crate::{
    addons::{self, Addon, Detail},
    auth::{Principal, now_ms},
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
    network,
    playback::{LiveError, run_output},
    relay::Relay,
};

static RUNNERS: Semaphore = Semaphore::const_new(3);
const MIRRORS: usize = 24;
const POSTER_LIMIT: usize = 10_000_000;

pub fn routes(api: &mut Api) {
    use Access::{Adults, Public};
    api.route("/web/sources", Method::GET, Adults, get(sources));
    api.route("/web/sources", Method::POST, Adults, post(add));
    api.route("/web/sources/{id}", Method::PUT, Adults, put(rename));
    api.route("/web/sources/{id}", Method::DELETE, Adults, delete(remove));
    api.route(
        "/web/sources/{id}/refresh",
        Method::POST,
        Adults,
        post(refresh),
    );
    api.route("/web/sources/{id}/items", Method::GET, Adults, get(items));
    api.route("/web/sources/{id}/kinds", Method::GET, Adults, get(kinds));
    api.route("/web/search", Method::GET, Adults, get(search));
    api.route("/web/saves", Method::GET, Adults, get(saves));
    api.route(
        "/web/saves/{id}",
        Method::DELETE,
        Adults,
        delete(remove_save),
    );
    api.route(
        "/web/saves/{id}/retry",
        Method::POST,
        Adults,
        post(retry_save),
    );
    api.route("/web/{id}/save", Method::POST, Adults, post(save));
    api.route("/web/{id}", Method::GET, Adults, get(detail));
    api.route("/web/{id}/playback", Method::POST, Adults, post(play));
    api.route("/webart/{file}", Method::GET, Public, get(art));
}

fn enabled(state: &crate::http::AppState) -> bool {
    state.capabilities.platform_helpers
        && std::env::var("NERDFLIX_WEB_ADAPTERS").as_deref() == Ok("1")
}

fn require_runner(state: &crate::http::AppState) -> ApiResult<()> {
    if enabled(state) {
        Ok(())
    } else {
        Err(ApiError::forbidden(
            "Trusted web adapters are disabled on this host",
        ))
    }
}

/// What a source is, from its stored file marker. Scripts have a file name there instead.
fn addon(file: &str, manifest: Option<&str>) -> Option<Addon> {
    if file == addons::ARCHIVE {
        return Some(Addon::Archive);
    }
    file.starts_with("addon-").then(|| {
        Addon::Remote(
            manifest
                .and_then(|text| serde_json::from_str(text).ok())
                .unwrap_or_default(),
        )
    })
}

#[derive(Clone)]
struct Source {
    id: i64,
    api: String,
    file: String,
    addon: Option<Addon>,
}

impl Source {
    fn read(db: &Connection, id: i64) -> ApiResult<Self> {
        db.query_row(
            "SELECT id, api, file, manifest FROM webvideo_sources WHERE id=?1",
            [id],
            |row| {
                let file: String = row.get(2)?;
                let manifest: Option<String> = row.get(3)?;
                Ok(Self {
                    id: row.get(0)?,
                    api: row.get(1)?,
                    addon: addon(&file, manifest.as_deref()),
                    file,
                })
            },
        )
        .optional()?
        .ok_or_else(ApiError::missing)
    }

    fn root(&self) -> ApiResult<Url> {
        self.api
            .split_whitespace()
            .next()
            .and_then(|s| network::http_url(s).ok())
            .ok_or_else(|| ApiError::bad("a site URL is required"))
    }

    fn path(&self, data: &FsPath) -> ApiResult<PathBuf> {
        let key = self
            .file
            .strip_prefix("web-")
            .and_then(|s| s.strip_suffix(".py"))
            .filter(|s| (8..=64).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_hexdigit()));
        if key.is_none() {
            return Err(ApiError::bad("invalid adapter file"));
        }
        Ok(data.join("webvideo").join(&self.file))
    }
}

#[derive(Clone, Copy)]
enum AdapterOp {
    List,
    Search,
    Item,
    Seasons,
    Resolve,
}

impl AdapterOp {
    fn name(self) -> &'static str {
        match self {
            Self::List => "list",
            Self::Search => "search",
            Self::Item => "item",
            Self::Seasons => "seasons",
            Self::Resolve => "resolve",
        }
    }
}

async fn run(
    state: &Shared,
    file: &FsPath,
    op: AdapterOp,
    api: &Url,
    arg: &str,
) -> ApiResult<String> {
    require_runner(state)?;
    let _slot = RUNNERS
        .try_acquire()
        .map_err(|_| ApiError::rate("All adapter workers are busy"))?;
    let metadata = tokio::fs::symlink_metadata(file)
        .await
        .map_err(|_| ApiError::missing())?;
    if !metadata.is_file() || metadata.len() > 200_000 {
        return Err(ApiError::bad("invalid adapter file"));
    }
    let bytes = tokio::fs::read(file).await.map_err(ApiError::internal)?;
    let work = tempfile::tempdir().map_err(ApiError::internal)?;
    let script = work.path().join("adapter.py");
    tokio::fs::write(&script, bytes)
        .await
        .map_err(ApiError::internal)?;
    let python = std::env::var_os("NERDFLIX_PYTHON").unwrap_or_else(|| {
        if cfg!(windows) {
            "python".into()
        } else {
            "python3".into()
        }
    });
    let mut cmd = Command::new(python);
    cmd.current_dir(work.path())
        .env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .arg("-I")
        .arg("-B")
        .arg(&script)
        .arg(op.name())
        .arg(api.as_str())
        .arg(arg);
    for key in ["PATH", "SystemRoot", "WINDIR"] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    let output = run_output(cmd, 90, 4 << 20).await.ok_or_else(|| {
        ApiError::upstream("The adapter failed, timed out, or exceeded its output limit")
    })?;
    String::from_utf8(output).map_err(|_| ApiError::upstream("The adapter must return UTF-8"))
}

async fn source_call(
    state: &Shared,
    source: &Source,
    op: AdapterOp,
    arg: &str,
) -> ApiResult<Value> {
    let raw = run(
        state,
        &source.path(&state.data_dir)?,
        op,
        &source.root()?,
        arg,
    )
    .await?;
    serde_json::from_str(raw.trim())
        .map_err(|_| ApiError::upstream("The adapter returned invalid JSON"))
}

fn array(raw: &Value) -> &[Value] {
    raw.as_array()
        .or_else(|| raw["posts"].as_array())
        .or_else(|| raw["items"].as_array())
        .map_or(&[], Vec::as_slice)
}

fn mirrors(raw: &Value) -> &[Value] {
    raw.as_array()
        .or_else(|| raw["servers"].as_array())
        .or_else(|| raw["embeds"].as_array())
        .map_or(&[], Vec::as_slice)
}

fn text(value: &Value, limit: usize) -> Option<String> {
    let value = value
        .as_str()
        .map(String::from)
        .or_else(|| value.as_i64().map(|n| n.to_string()))?;
    let value: String = value.trim().chars().take(limit).collect();
    (!value.is_empty()).then_some(value)
}

struct Post {
    key: String,
    title: String,
    year: Option<i64>,
    poster: Option<String>,
    overview: String,
    rating: Option<f64>,
    kind: Option<String>,
}

impl Post {
    fn parse(raw: &Value, root: &Url) -> Option<Self> {
        let key = ["_id", "id", "slug"]
            .iter()
            .find_map(|field| text(&raw[field], 500))?;
        let title = text(&raw["title"], 400).or_else(|| text(&raw["name"], 400))?;
        let image = raw["poster"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| raw["images"]["poster"].as_str())
            .or_else(|| raw["thumbnail"].as_str());
        let poster = image
            .filter(|s| s.len() <= 2000 && (s.starts_with('/') || s.contains("://")))
            .and_then(|image| root.join(image).ok())
            .filter(|url| network::http_url(url.as_str()).is_ok() && network::host_is_public(url))
            .map(|url| url.to_string());
        let year = text(&raw["release_date"], 4)
            .or_else(|| text(&raw["year"], 4))
            .and_then(|s| s.parse().ok());
        let overview = text(&raw["overview"], 5000)
            .or_else(|| text(&raw["description"], 5000))
            .unwrap_or_default();
        let rating = ["rating", "imdb_rating"]
            .iter()
            .find_map(|field| {
                raw[field]
                    .as_f64()
                    .or_else(|| raw[field].as_str()?.parse().ok())
            })
            .filter(|rating| (0.0..=10.0).contains(rating));
        Some(Self {
            key,
            title,
            year,
            poster,
            overview,
            rating,
            kind: text(&raw["type"], 20),
        })
    }

    fn store(&self, db: &Connection, source: i64) -> rusqlite::Result<i64> {
        db.query_row(
            "INSERT INTO webvideo_items(source_id, key, title, year, poster, overview, rating, type)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(source_id, key) DO UPDATE SET title=excluded.title, year=excluded.year,
             poster=excluded.poster, overview=excluded.overview, rating=excluded.rating, type=excluded.type
             RETURNING id",
            params![source, self.key, self.title, self.year, self.poster, self.overview, self.rating, self.kind],
            |row| row.get(0),
        )
    }
}

fn card(mut row: Value) -> Value {
    let id = row["id"].as_i64().unwrap_or_default();
    row["id"] = json!(format!("w{id}"));
    if let Some(fields) = row.as_object_mut() {
        fields.remove("tmdb_id");
        fields.remove("info");
    }
    if !row["poster"].is_null() {
        row["poster"] = json!(format!("/api/webart/w{id}.img"));
    }
    row
}

async fn sources(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    Query(query): Query<Browse>,
) -> ApiResult {
    // An add-on's address can hold the admin's private key for it.
    let can_manage = crate::account::admin_only(principal).is_ok();
    let manage = can_manage && query.manage.is_some();
    with_db(state, move |db, state| {
        let mut list = rows(
            db,
            "SELECT id, name, api, refreshed_at, file, manifest FROM webvideo_sources
             ORDER BY file <> 'archive', name COLLATE NOCASE, id",
            [],
        )?;
        // Some add-ons only supply videos for titles that another one lists.
        list.retain_mut(|source| {
            let addon = addon(
                source["file"].as_str().unwrap_or(""),
                source["manifest"].as_str(),
            );
            if let Some(fields) = source.as_object_mut() {
                fields.remove("file");
                fields.remove("manifest");
                if !can_manage {
                    fields.remove("api");
                }
            }
            source["kind"] = json!(addon.as_ref().map_or("script", Addon::kind));
            source["enabled"] = json!(addon.is_some() || enabled(state));
            manage || addon.is_none_or(|addon| !addon.labels().is_empty())
        });
        Ok(Json(json!(list)))
    })
    .await
}

async fn add(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Json(body): Json<Value>,
) -> ApiResult {
    crate::account::admin_only(p)?;
    if let Some(addon) = body["addon"].as_str() {
        return add_addon(state, addon).await;
    }
    require_runner(&state)?;
    let name = text(&body["name"], 40).ok_or_else(|| ApiError::bad("a name is required"))?;
    let raw = body["api"]
        .as_str()
        .filter(|s| s.len() <= 1000)
        .unwrap_or("");
    let urls: Vec<_> = raw
        .split_whitespace()
        .map(network::http_url)
        .collect::<Result<_, _>>()
        .map_err(ApiError::bad)?;
    if urls.is_empty() || urls.len() > 6 || urls.iter().any(|url| !network::host_is_public(url)) {
        return Err(ApiError::bad(
            "One to six public http(s) site URLs are required",
        ));
    }
    let script = body["script"]
        .as_str()
        .filter(|s| (40..=200_000).contains(&s.len()))
        .ok_or_else(|| {
            ApiError::bad("The site's Python adapter file is required (up to 200 KB)")
        })?;
    let dir = state.data_dir.join("webvideo");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(ApiError::internal)?;
    let pending = tempfile::Builder::new()
        .prefix("import-")
        .suffix(".py")
        .tempfile_in(&dir)
        .map_err(ApiError::internal)?;
    tokio::fs::write(pending.path(), script)
        .await
        .map_err(ApiError::internal)?;
    let output = run(&state, pending.path(), AdapterOp::List, &urls[0], "1").await?;
    let value: Value = serde_json::from_str(&output)
        .map_err(|_| ApiError::bad("Adapter probe returned invalid JSON"))?;
    let posts = parse_posts(&value, &urls[0]);
    if posts.is_empty() {
        return Err(ApiError::bad("The adapter returned no catalog for page 1"));
    }
    let file = format!("web-{}.py", hex::encode(rand::random::<[u8; 16]>()));
    let api = urls.iter().map(Url::as_str).collect::<Vec<_>>().join(" ");
    with_db(state, move |db, _| {
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO webvideo_sources(name, api, file, refreshed_at) VALUES(?1,?2,?3,?4)",
            params![name, api, file, now_ms()],
        )?;
        let id = tx.last_insert_rowid();
        for post in posts {
            post.store(&tx, id)?;
        }
        let stored = dir.join(&file);
        pending
            .persist_noclobber(&stored)
            .map_err(ApiError::internal)?;
        if let Err(error) = tx.commit() {
            let _ = std::fs::remove_file(stored);
            return Err(error.into());
        }
        Ok(Json(json!({"id": id})))
    })
    .await
}

/// Turns on the built-in Internet Archive, or adds a remote add-on from its link.
async fn add_addon(state: Shared, link: &str) -> ApiResult {
    let (name, api, file, manifest) = if link == addons::ARCHIVE {
        let name = "Internet Archive".to_owned();
        (name, addons::ARCHIVE_ROOT.to_owned(), link.to_owned(), None)
    } else {
        let url = addons::manifest_url(link)?;
        let (name, manifest) = addons::manifest(&url).await?;
        let file = format!("addon-{}", hex::encode(rand::random::<[u8; 16]>()));
        (name, url.to_string(), file, Some(manifest.to_string()))
    };
    with_db(state, move |db, _| {
        let added = db.execute(
            "INSERT INTO webvideo_sources(name, api, file, refreshed_at, manifest)
             SELECT ?1,?2,?3,?4,?5 WHERE NOT EXISTS (SELECT 1 FROM webvideo_sources WHERE api=?2 OR name=?1 COLLATE NOCASE)",
            params![name, api, file, now_ms(), manifest],
        )?;
        if added == 0 {
            return Err(ApiError::conflict(
                "An add-on with this link or name is already here",
            ));
        }
        Ok(Json(json!({"id": db.last_insert_rowid(), "name": name})))
    })
    .await
}

async fn rename(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    Json(body): Json<Value>,
) -> ApiResult {
    crate::account::admin_only(p)?;
    let name = text(&body["name"], 40).ok_or_else(|| ApiError::bad("a name is required"))?;
    with_db(state, move |db, _| {
        if db.execute(
            "UPDATE webvideo_sources SET name=?1 WHERE id=?2",
            params![name, id],
        )? == 0
        {
            return Err(ApiError::missing());
        }
        Ok(ok())
    })
    .await
}

async fn remove(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    crate::account::admin_only(p)?;
    let source = with_db(state.clone(), move |db, _| {
        let source = Source::read(db, id)?;
        db.execute("DELETE FROM webvideo_sources WHERE id=?1", [id])?;
        Ok(source)
    })
    .await?;
    if let Ok(file) = source.path(&state.data_dir) {
        let _ = tokio::fs::remove_file(file).await;
    }
    Ok(ok())
}

#[derive(Default, Deserialize)]
struct Browse {
    page: Option<usize>,
    cat: Option<String>,
    pages: Option<usize>,
    q: Option<String>,
    source: Option<i64>,
    manage: Option<String>,
    all: Option<String>,
}

fn parse_posts(raw: &Value, root: &Url) -> Vec<Post> {
    array(raw)
        .iter()
        .take(500)
        .filter_map(|item| Post::parse(item, root))
        .collect()
}

async fn save_posts(state: Shared, source: Source, posts: Vec<Post>) -> ApiResult<Vec<Value>> {
    with_db(state, move |db, _| {
        let tx = db.transaction()?;
        if Source::read(&tx, source.id)?.file != source.file {
            return Err(ApiError::missing());
        }
        let mut saved = Vec::with_capacity(posts.len());
        for post in posts {
            let id = post.store(&tx, source.id)?;
            saved.push(card(
                json!({"id": id, "key":post.key, "title":post.title, "year":post.year,
                "poster":post.poster, "rating":post.rating, "type":post.kind}),
            ));
        }
        tx.commit()?;
        Ok(saved)
    })
    .await
}

async fn refresh(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    Query(query): Query<Browse>,
) -> ApiResult {
    crate::account::admin_only(p)?;
    let source = with_db(state.clone(), move |db, _| Source::read(db, id)).await?;
    if source.addon.is_some() {
        let manifest = match source.addon {
            Some(Addon::Remote(_)) => {
                let (_, manifest) = addons::manifest(&source.root()?).await?;
                Some(manifest.to_string())
            }
            _ => None,
        };
        return with_db(state, move |db, _| {
            db.execute(
                "UPDATE webvideo_sources SET refreshed_at=?1, manifest=?2 WHERE id=?3 AND file=?4",
                params![now_ms(), manifest, id, source.file],
            )?;
            Ok(Json(json!({"added": 0})))
        })
        .await;
    }
    require_runner(&state)?;
    let file = source.path(&state.data_dir)?;
    let mut count = 0;
    for api in source.api.split_whitespace() {
        let url = network::http_url(api).map_err(ApiError::bad)?;
        for page in 1..=query.pages.unwrap_or(5).clamp(1, 50) {
            let raw = match run(&state, &file, AdapterOp::List, &url, &page.to_string()).await {
                Ok(raw) => raw,
                Err(error) if page == 1 => return Err(error),
                Err(_) => break,
            };
            let raw: Value = serde_json::from_str(&raw)
                .map_err(|_| ApiError::upstream("Adapter returned invalid JSON"))?;
            let posts = parse_posts(&raw, &url);
            if posts.is_empty() {
                break;
            }
            count += save_posts(state.clone(), source.clone(), posts)
                .await?
                .len();
        }
    }
    with_db(state, move |db, _| {
        db.execute(
            "UPDATE webvideo_sources SET refreshed_at=?1 WHERE id=?2 AND file=?3",
            params![now_ms(), id, source.file],
        )?;
        Ok(Json(json!({"added": count})))
    })
    .await
}

async fn items(
    State(state): State<Shared>,
    Path(id): Path<i64>,
    Query(query): Query<Browse>,
) -> ApiResult {
    let offset = query.page.unwrap_or(0).min(100_000) as i64 * 200;
    let cat: String = query.cat.unwrap_or_default().chars().take(40).collect();
    let source = with_db(state.clone(), move |db, _| Source::read(db, id)).await;
    if let Ok(source) = source
        && let Some(addon) = &source.addon
    {
        let root = source.root()?;
        let page = query.page.unwrap_or(0).min(1000);
        let posts = parse_posts(
            &json!(addon.browse(&root, &cat, page, query.all.is_some()).await?),
            &root,
        );
        return Ok(Json(json!(save_posts(state, source, posts).await?)));
    }
    with_db(state, move |db, _| {
        let result = rows(db, "SELECT id, key, title, year, rating, poster, type FROM webvideo_items
            WHERE source_id=?1 AND (?2='' OR type=?2) AND (?2<>'' OR COALESCE(type,'') <> 'episodes')
            ORDER BY title COLLATE NOCASE,id LIMIT 200 OFFSET ?3", params![id, cat, offset])?;
        Ok(Json(json!(result.into_iter().map(card).collect::<Vec<_>>())))
    }).await
}

async fn kinds(State(state): State<Shared>, Path(id): Path<i64>) -> ApiResult {
    with_db(state, move |db, _| {
        if let Some(addon) = Source::read(db, id)?.addon {
            return Ok(Json(json!(addon.labels())));
        }
        let values = rows(
            db,
            "SELECT DISTINCT type FROM webvideo_items
            WHERE source_id=?1 AND type IS NOT NULL AND type <> 'episodes' ORDER BY type",
            [id],
        )?;
        Ok(Json(json!(
            values
                .into_iter()
                .map(|row| row["type"].clone())
                .collect::<Vec<_>>()
        )))
    })
    .await
}

async fn search(State(state): State<Shared>, Query(query): Query<Browse>) -> ApiResult {
    let q: String = query
        .q
        .unwrap_or_default()
        .trim()
        .chars()
        .take(120)
        .collect();
    if q.is_empty() {
        return Ok(Json(json!([])));
    }
    let only = query.source;
    let all = query.all.is_some();
    let (sources, cached) = with_db(state.clone(), {
        let q = q.clone();
        move |db, _| {
            let sources = rows(
                db,
                "SELECT id FROM webvideo_sources WHERE ?1 IS NULL OR id=?1
                 ORDER BY file <> 'archive', name COLLATE NOCASE LIMIT 40",
                [only],
            )?
            .into_iter()
            .filter_map(|row| Source::read(db, row["id"].as_i64()?).ok())
            .collect::<Vec<_>>();
            let cached = rows(
                db,
                "SELECT id, key, title, year, rating, poster, type FROM webvideo_items
                WHERE instr(lower(title),lower(?1)) > 0 AND COALESCE(type,'') <> 'episodes'
                AND (?2 IS NULL OR source_id=?2)
                AND source_id NOT IN (SELECT id FROM webvideo_sources WHERE file='archive')
                ORDER BY title COLLATE NOCASE, id LIMIT 100",
                params![q, only],
            )?;
            Ok((sources, cached))
        }
    })
    .await?;
    let mut result = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    for source in sources {
        if source.addon.is_none() && !enabled(&state) {
            continue;
        }
        let call = async {
            match &source.addon {
                // A slow add-on leaves time for the others.
                Some(addon) => {
                    let root = source.root()?;
                    let limit = Duration::from_secs(if only.is_some() { 12 } else { 6 });
                    tokio::time::timeout(limit, addon.search(&root, &q, all))
                        .await
                        .unwrap_or_else(|_| Err(ApiError::upstream("The add-on timed out")))
                        .map(|posts| json!(posts))
                }
                None => source_call(&state, &source, AdapterOp::Search, &q).await,
            }
        };
        match tokio::time::timeout_at(deadline, call).await {
            Ok(Ok(raw)) => {
                let posts = parse_posts(&raw, &source.root()?);
                result.extend(
                    save_posts(state.clone(), source, posts)
                        .await
                        .unwrap_or_default(),
                );
            }
            // Asked for by name, so an empty list would be misleading.
            Ok(Err(error)) if only.is_some() && source.addon.is_some() => return Err(error),
            Ok(Err(_)) => {}
            Err(_) => break,
        }
    }
    result.extend(cached.into_iter().map(card));
    let mut seen = std::collections::HashSet::new();
    result.retain(|item| seen.insert(item["id"].as_str().unwrap_or("").to_owned()));
    result.truncate(200);
    Ok(Json(json!(result)))
}

/// Finds an add-on title's text, episodes and videos. Clients never get the video addresses,
/// which can hold an add-on's private key.
async fn addon_detail(state: &Shared, source: &Source, key: &str) -> ApiResult<Detail> {
    if matches!(source.addon, Some(Addon::Archive)) {
        return addons::archive_item(&source.root()?, key).await;
    }
    let first = source.id;
    let addons = with_db(state.clone(), move |db, _| {
        let list = rows(
            db,
            "SELECT id, name FROM webvideo_sources WHERE manifest IS NOT NULL
             ORDER BY id <> ?1, name COLLATE NOCASE LIMIT 20",
            [first],
        )?;
        Ok(list
            .into_iter()
            .filter_map(|row| {
                let source = Source::read(db, row["id"].as_i64()?).ok()?;
                let Some(Addon::Remote(manifest)) = &source.addon else {
                    return None;
                };
                Some((
                    row["name"].as_str()?.to_owned(),
                    source.root().ok()?,
                    manifest.clone(),
                ))
            })
            .collect::<Vec<_>>())
    })
    .await?;
    addons::remote_item(&addons, key).await
}

/// What TMDB knows about an Internet Archive film, looked up once. `full` also gets its details.
async fn film_info(state: &Shared, id: i64, full: bool) -> ApiResult<Value> {
    let (row, key) = with_db(state.clone(), move |db, _| {
        let row = rows(
            db,
            "SELECT i.title, i.year, i.tmdb_id, i.info FROM webvideo_items i
             JOIN webvideo_sources s ON s.id=i.source_id WHERE i.id=?1 AND s.file='archive'",
            [id],
        )?
        .pop();
        Ok((row, crate::metadata::key(db)?))
    })
    .await?;
    let (Some(row), Some(key)) = (row, key) else {
        return Ok(Value::Null);
    };
    let mut info: Value = row["info"]
        .as_str()
        .and_then(|info| serde_json::from_str(info).ok())
        .unwrap_or_default();
    let mut film = row["tmdb_id"].as_i64();
    if film.is_none() {
        let (title, year) =
            addons::film_name(row["title"].as_str().unwrap_or(""), row["year"].as_i64());
        let mut found = Value::Null;
        // The year finds old films that newer ones with the same name would crowd out.
        for wanted in [year, year.map(|year| year - 1), None] {
            if title.is_empty() || (wanted.is_none() && year.is_some()) {
                continue;
            }
            let results = crate::metadata::search_tmdb(&key, false, &title, wanted).await?;
            if let Some(same) = crate::metadata::same_film(&results, &title, year) {
                found = same.clone();
                break;
            }
        }
        film = Some(found["id"].as_i64().unwrap_or(0));
        info = json!({"poster": found["poster_path"]});
        keep_info(state, id, film, &info).await?;
    }
    if let Some(film) = film.filter(|film| full && *film > 0 && info["genres"].is_null()) {
        let source = crate::metadata::get_details(&key, false, film).await?;
        info = crate::metadata::parse_details(&source);
        info["year"] = json!(crate::metadata::year(&source));
        keep_info(state, id, Some(film), &info).await?;
    }
    Ok(info)
}

async fn keep_info(state: &Shared, id: i64, film: Option<i64>, info: &Value) -> ApiResult<()> {
    let info = info.to_string();
    with_db(state.clone(), move |db, _| {
        db.execute(
            "UPDATE webvideo_items SET tmdb_id=?1, info=?2 WHERE id=?3",
            params![film, info, id],
        )?;
        Ok(())
    })
    .await
}

async fn describe_addon(state: &Shared, source: Source, row: Value, manager: bool) -> ApiResult {
    let key = row["key"].as_str().ok_or_else(ApiError::missing)?;
    let found = addon_detail(state, &source, key).await?;
    let root = source.root()?;
    let can_save = manager && state.capabilities.writable_media;
    let mut seasons = Vec::new();
    for (season, episodes) in found.seasons {
        let episodes = save_posts(
            state.clone(),
            source.clone(),
            parse_posts(&json!(episodes), &root),
        )
        .await?;
        if !episodes.is_empty() {
            seasons.push(json!({"season": season, "episodes": episodes}));
        }
    }
    let item = row["id"].as_i64().unwrap_or_default();
    let mut data = card(row);
    if let Some(fields) = data.as_object_mut() {
        fields.remove("source_id");
    }
    if let Some(overview) = found.overview {
        data["overview"] = json!(overview.chars().take(5000).collect::<String>());
    }
    if matches!(source.addon, Some(Addon::Archive)) {
        data["unlabelled"] = json!(found.license.is_none());
        // TMDB being away must not hide the film.
        let info = film_info(state, item, true).await.unwrap_or_default();
        if let Some(overview) = info["overview"].as_str() {
            data["notes"] = data["overview"].take();
            data["overview"] = json!(overview);
        }
        for name in ["rating", "year"] {
            if !info[name].is_null() {
                data[name] = info[name].clone();
            }
        }
        for name in ["genres", "runtimeMin"] {
            data[name] = info[name].clone();
        }
        data["cast"] = json!(
            info["cast"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|person| person["name"].as_str())
                .take(6)
                .collect::<Vec<_>>()
        );
    }
    data["servers"] = json!(
        found
            .streams
            .iter()
            .take(MIRRORS)
            .map(
                |stream| json!({"name": stream.name, "lang": null, "quality": stream.quality, "duration": stream.duration,
                "canSave": can_save && stream.extension.is_some()})
            )
            .collect::<Vec<_>>()
    );
    data["seasons"] = if seasons.is_empty() {
        Value::Null
    } else {
        json!(seasons)
    };
    data["license"] = json!(found.license);
    data["link"] = json!(found.link);
    data["skipped"] = json!(found.skipped);
    data["canPlay"] = json!(state.capabilities.live_transcode());
    Ok(Json(data))
}

async fn save(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> ApiResult {
    crate::account::library_only(p)?;
    if !state.capabilities.writable_media {
        return Err(ApiError::forbidden("This host cannot save to its library"));
    }
    let library = body["library"]
        .as_i64()
        .ok_or_else(|| ApiError::bad("choose a library"))?;
    let item = web_id(&id)?;
    let (source, row) = load_item(state.clone(), item).await?;
    if source.addon.is_none() {
        return Err(ApiError::bad("Only add-on videos can be saved"));
    }
    let key = row["key"].as_str().ok_or_else(ApiError::missing)?;
    let mut found = addon_detail(&state, &source, key).await?;
    let index = body["server"].as_u64().unwrap_or(0) as usize;
    if index >= found.streams.len().min(MIRRORS) {
        return Err(ApiError::not_found("That video is no longer offered"));
    }
    let stream = found.streams.swap_remove(index);
    let extension = stream
        .extension
        .ok_or_else(|| ApiError::bad("The library cannot use this kind of file"))?;
    let mut title = row["title"].as_str().unwrap_or("Video").to_owned();
    let mut year = row["year"].as_i64();
    if found.separate {
        title = format!("{title} - {}", stream.name);
        year = None;
    } else if let Ok(info) = film_info(&state, item, true).await
        && let Some(name) = info["title"].as_str().filter(|name| !name.is_empty())
    {
        // The library then finds the same poster and description.
        title = name.into();
        year = info["year"].as_i64().or(year);
    }
    let name = addons::file_name(&title, year, &extension)?;
    let staged = crate::scanner::stage(&state, library).await?;
    addons::free_name(&staged.folder, &name).await?;
    let id = addons::start_save(&state, format!("w{item}"), title, stream.url, name, staged)?;
    Ok(Json(json!({"id": id})))
}

async fn saves(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    crate::account::library_only(p)?;
    Ok(Json(state.saves.view()))
}

async fn remove_save(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<u64>,
) -> ApiResult {
    crate::account::library_only(p)?;
    if let Some(copy) = state.saves.remove(id).await.ok_or_else(ApiError::missing)? {
        crate::copies::forget(&state, copy).await?;
    }
    Ok(ok())
}

async fn retry_save(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<u64>,
) -> ApiResult {
    crate::account::library_only(p)?;
    let copy = state.saves.stopped_copy(id).ok_or_else(ApiError::missing)?;
    Ok(Json(
        json!({"id": crate::copies::queue(&state, copy).await?}),
    ))
}

fn web_id(value: &str) -> ApiResult<i64> {
    value
        .strip_prefix('w')
        .unwrap_or(value)
        .parse::<i64>()
        .ok()
        .filter(|id| *id > 0)
        .ok_or_else(ApiError::missing)
}

async fn load_item(state: Shared, id: i64) -> ApiResult<(Source, Value)> {
    with_db(state, move |db, _| {
        let row = rows(db, "SELECT * FROM webvideo_items WHERE id=?1", [id])?
            .pop()
            .ok_or_else(ApiError::missing)?;
        let source = Source::read(db, row["source_id"].as_i64().ok_or_else(ApiError::missing)?)?;
        Ok((source, row))
    })
    .await
}

async fn detail(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<String>,
) -> ApiResult {
    let (source, row) = load_item(state.clone(), web_id(&id)?).await?;
    if source.addon.is_some() {
        let manager = crate::account::library_only(p).is_ok();
        return describe_addon(&state, source, row, manager).await;
    }
    let key = row["key"].as_str().ok_or_else(ApiError::missing)?;
    let mut seasons = Vec::new();
    let raw = if enabled(&state) {
        source_call(&state, &source, AdapterOp::Item, key).await?
    } else {
        Value::Null
    };
    let servers: Vec<_> = mirrors(&raw).iter().enumerate().take(MIRRORS).map(|(i, mirror)| json!({
        "name":text(&mirror["name"],40).or_else(||text(&mirror["server"],40)).unwrap_or_else(||format!("Server {}",i+1)),
        "lang":text(&mirror["lang"],40),"quality":text(&mirror["quality"],40)
    })).collect();
    let kind = row["type"].as_str().unwrap_or("").to_lowercase();
    if enabled(&state)
        && ["show", "series", "anime"]
            .iter()
            .any(|type_| kind.contains(type_))
        && let Ok(raw) = source_call(&state, &source, AdapterOp::Seasons, key).await
    {
        let root = source.root()?;
        for (index, season) in array(&raw).iter().take(60).enumerate() {
            let episodes = save_posts(
                state.clone(),
                source.clone(),
                parse_posts(&season["episodes"], &root),
            )
            .await?;
            if !episodes.is_empty() {
                seasons.push(json!({"season":season["season"].as_i64().unwrap_or((index+1) as i64),"episodes":episodes}));
            }
        }
    }
    let mut data = card(row);
    if let Some(fields) = data.as_object_mut() {
        fields.remove("source_id");
    }
    data["servers"] = json!(servers);
    data["seasons"] = if seasons.is_empty() {
        Value::Null
    } else {
        json!(seasons)
    };
    data["canPlay"] = json!(enabled(&state) && state.capabilities.live_transcode());
    Ok(Json(data))
}

async fn play(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> ApiResult<Response> {
    if !state.capabilities.live_transcode() {
        return Err(ApiError::forbidden("This host cannot transcode web video"));
    }
    with_db(state.clone(), move |db, _| {
        crate::screen_time::check(db, p.profile, true)
    })
    .await?;
    let (source, row) = load_item(state.clone(), web_id(&id)?).await?;
    let key = row["key"].as_str().ok_or_else(ApiError::missing)?;
    // Either finished video addresses, or pages for the script to resolve.
    let (links, separate) = if source.addon.is_some() {
        let found = addon_detail(&state, &source, key).await?;
        let links: Vec<_> = found
            .streams
            .into_iter()
            .map(|stream| Some(stream.url))
            .collect();
        (links, found.separate)
    } else {
        require_runner(&state)?;
        let raw = source_call(&state, &source, AdapterOp::Item, key).await?;
        let links = mirrors(&raw)
            .iter()
            .map(|mirror| {
                mirror["url"]
                    .as_str()
                    .filter(|s| s.len() <= 2000)
                    .and_then(|url| network::http_url(url).ok())
                    .filter(network::host_is_public)
            })
            .collect();
        (links, false)
    };
    let requested = body["server"].as_u64().unwrap_or_default() as usize;
    let start = body["start"]
        .as_f64()
        .unwrap_or_default()
        .clamp(0.0, 86_400.0);
    let audio = body["audio"]
        .as_i64()
        .filter(|index| (0..4096).contains(index));
    if let Some(old) = body["replace"].as_str() {
        state.playback.stop_web(old, p.profile);
    }
    let root = source.root()?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(65);
    let mut order: Vec<_> = mirror_order(links.len().min(MIRRORS), requested).collect();
    if separate {
        order.truncate(1);
    }
    for index in order {
        let Some(link) = &links[index] else {
            continue;
        };
        let url = if source.addon.is_some() {
            link.clone()
        } else {
            let file = source.path(&state.data_dir)?;
            let Ok(Ok(raw)) = tokio::time::timeout_at(
                deadline,
                run(&state, &file, AdapterOp::Resolve, &root, link.as_str()),
            )
            .await
            else {
                continue;
            };
            let json = serde_json::from_str::<Value>(raw.trim()).unwrap_or_default();
            let resolved = json
                .as_str()
                .or_else(|| json["url"].as_str())
                .unwrap_or(raw.trim());
            let Ok(url) = network::http_url(resolved) else {
                continue;
            };
            if !network::host_is_public(&url) {
                continue;
            }
            url
        };
        for copy in [true, false] {
            let relay = Relay::start(url.clone(), None)
                .await
                .map_err(ApiError::internal)?;
            let result = tokio::time::timeout_at(
                deadline,
                state
                    .playback
                    .web(relay, source.id, p.profile, start, audio, copy),
            )
            .await;
            match result {
                Ok(Ok(mut result)) => {
                    crate::playback::claim(&state, result["sid"].as_str().unwrap_or(""), p, true)
                        .await?;
                    result["server"] = json!(index);
                    return Ok(Json(result).into_response());
                }
                Ok(Err(LiveError::Busy)) => {
                    return Ok((
                        StatusCode::CONFLICT,
                        Json(json!({"error":"This source already has two viewers"})),
                    )
                        .into_response());
                }
                Ok(Err(LiveError::NoSignal)) => {}
                Err(_) => return Err(ApiError::upstream("Playback timed out")),
            }
        }
    }
    Err(ApiError::upstream("No playable server could be resolved"))
}

async fn art(State(state): State<Shared>, Path(file): Path<String>) -> ApiResult<Response> {
    let id = web_id(file.split('.').next().unwrap_or(""))?;
    let info = film_info(&state, id, false).await;
    // A lookup that failed is tried again soon.
    let age = if info.is_ok() { 86_400 } else { 300 };
    let poster = info.unwrap_or_default()["poster"]
        .as_str()
        .map(|path| format!("https://image.tmdb.org/t/p/w342{path}"));
    let url = with_db(state.clone(), move |db, _| {
        let value: Option<String> = db
            .query_row(
                "SELECT poster FROM webvideo_items WHERE id=?1",
                [id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        poster
            .or(value)
            .and_then(|url| network::http_url(&url).ok())
            .ok_or_else(ApiError::missing)
    })
    .await?;
    let key = hex::encode(crate::auth::sha(url.as_str()));
    let cache = state.data_dir.join("webvideo").join("art");
    let file = cache.join(format!("{id}-{key}"));
    let bytes = match tokio::fs::read(&file).await {
        Ok(data) if data.len() <= POSTER_LIMIT => data,
        _ => {
            let result = network::get(url, Default::default(), None, Duration::from_secs(12))
                .await
                .map_err(|_| ApiError::missing())?;
            if !result.status().is_success() {
                return Err(ApiError::missing());
            }
            let bytes = network::read(result, POSTER_LIMIT)
                .await
                .map_err(|_| ApiError::missing())?;
            if image_type(&bytes).is_some() && tokio::fs::create_dir_all(&cache).await.is_ok() {
                let _ = tokio::fs::write(file, &bytes).await;
            }
            bytes
        }
    };
    let kind = image_type(&bytes).ok_or_else(ApiError::missing)?;
    Ok((
        [
            ("content-type", kind.to_owned()),
            ("cache-control", format!("public, max-age={age}")),
        ],
        bytes,
    )
        .into_response())
}

fn image_type(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0xff, 0xd8, 0xff, ..] => Some("image/jpeg"),
        b if b.starts_with(b"\x89PNG\r\n\x1a\n") => Some("image/png"),
        b if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") => Some("image/gif"),
        b if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") => Some("image/webp"),
        b if b.get(4..12) == Some(b"ftypavif") => Some("image/avif"),
        _ => None,
    }
}

use std::{
    cmp::Ordering,
    collections::HashMap,
    fs::{self, File},
    io::{self, BufReader, Read},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use axum::{
    Extension, Json,
    extract::{DefaultBodyLimit, Path as RoutePath, Query, State},
    http::{HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, put},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use zip::ZipArchive;

use crate::{
    auth::{Auth, Principal, now_ms},
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, local_file, ok, with_db},
};

const PHOTO_SIGN: i64 = 6_000_000_000;
const COMIC_SIGN: i64 = 10_000_000_000;
const GAME_SIGN: i64 = 8_000_000_000;
const MAX_STATE: usize = 32 << 20;
const MAX_PAGE: u64 = 32 << 20;

pub fn routes(api: &mut Api) {
    use Access::{Adults, Public};
    api.route("/photos", Method::GET, Adults, get(photos));
    api.route("/photos/albums", Method::GET, Adults, get(photo_albums));
    api.route(
        "/photofile/{id}/{exp}/{sig}/{size}",
        Method::GET,
        Public,
        get(photo_file),
    );
    api.route("/comics", Method::GET, Adults, get(comics));
    api.route("/comics/{id}", Method::GET, Adults, get(comic));
    api.route(
        "/comics/{id}/progress",
        Method::PUT,
        Adults,
        put(comic_progress),
    );
    api.route(
        "/comicfile/{id}/{exp}/{sig}/{page}",
        Method::GET,
        Public,
        get(comic_file),
    );
    api.route("/games", Method::GET, Adults, get(games));
    api.route("/games/{id}", Method::GET, Adults, get(game));
    api.route("/games/{id}/state", Method::GET, Adults, get(game_state));
    api.route(
        "/games/{id}/state",
        Method::PUT,
        Adults,
        put(save_game).layer(DefaultBodyLimit::max(48 << 20)),
    );
    api.route("/gamefile/{id}/{exp}/{sig}", Method::GET, Public, get(rom));
}

#[derive(Clone, Copy)]
pub enum Kind {
    Photos,
    Comics,
    Games,
}

impl Kind {
    fn table(self) -> &'static str {
        match self {
            Self::Photos => "photos",
            Self::Comics => "comics",
            Self::Games => "games",
        }
    }
}

fn system(ext: &str) -> Option<(&'static str, &'static str)> {
    Some(match ext {
        "nes" => ("nes", "NES"),
        "sfc" | "smc" => ("snes", "SNES"),
        "gb" => ("gb", "Game Boy"),
        "gbc" => ("gb", "Game Boy Color"),
        "gba" => ("gba", "Game Boy Advance"),
        "md" | "gen" | "smd" => ("segaMD", "Mega Drive"),
        "sms" => ("segaMS", "Master System"),
        "gg" => ("segaGG", "Game Gear"),
        "n64" | "z64" | "v64" => ("n64", "Nintendo 64"),
        "nds" => ("nds", "Nintendo DS"),
        "pce" => ("pce", "PC Engine"),
        "a26" => ("atari2600", "Atari 2600"),
        _ => return None,
    })
}

fn image_type(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return None,
    })
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

enum Details {
    Photo {
        album: String,
        taken: i64,
        lat: Option<f64>,
        lon: Option<f64>,
    },
    Comic {
        pages: usize,
    },
    Game {
        ext: String,
    },
}

pub struct Entry {
    path: String,
    title: String,
    size: i64,
    details: Details,
}

fn mtime(metadata: &fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .map_or(0, |time| match time.duration_since(UNIX_EPOCH) {
            Ok(duration) => duration.as_millis() as i64,
            Err(error) => -(error.duration().as_millis() as i64),
        })
}

fn exif(path: &Path) -> Option<(Option<i64>, Option<f64>, Option<f64>)> {
    use exif::{In, Tag, Value as ExifValue};
    let file = File::open(path).ok()?.take(131_072);
    let data = exif::Reader::new()
        .read_from_container(&mut BufReader::new(file))
        .ok()?;
    let read_ascii = |tag| match &data.get_field(tag, In::PRIMARY)?.value {
        ExifValue::Ascii(values) => std::str::from_utf8(values.first()?).ok(),
        _ => None,
    };
    let taken = read_ascii(Tag::DateTimeOriginal)
        .or_else(|| read_ascii(Tag::DateTime))
        .and_then(|value| {
            chrono::NaiveDateTime::parse_from_str(value.trim(), "%Y:%m:%d %H:%M:%S").ok()
        })
        .map(|date| date.and_utc().timestamp_millis());
    let coord = |tag, sign| {
        let ExifValue::Rational(values) = &data.get_field(tag, In::PRIMARY)?.value else {
            return None;
        };
        let [degree, minute, second] = values.as_slice() else {
            return None;
        };
        let value = degree.to_f64() + minute.to_f64() / 60.0 + second.to_f64() / 3600.0;
        let sign = if matches!(read_ascii(sign), Some("S" | "W")) {
            -1.0
        } else {
            1.0
        };
        value.is_finite().then_some(value * sign)
    };
    Some((
        taken,
        coord(Tag::GPSLatitude, Tag::GPSLatitudeRef),
        coord(Tag::GPSLongitude, Tag::GPSLongitudeRef),
    ))
}

fn natural_order(a: &str, b: &str) -> Ordering {
    let a = a.to_lowercase();
    let b = b.to_lowercase();
    let ag = a
        .as_bytes()
        .chunk_by(|x, y| x.is_ascii_digit() == y.is_ascii_digit());
    let bg = b
        .as_bytes()
        .chunk_by(|x, y| x.is_ascii_digit() == y.is_ascii_digit());
    let trim = |chunk: &[u8]| {
        chunk
            .iter()
            .position(|ch| *ch != b'0')
            .unwrap_or(chunk.len())
    };
    for (a, b) in ag.zip(bg) {
        let order = if a[0].is_ascii_digit() && b[0].is_ascii_digit() {
            let (a, b) = (&a[trim(a)..], &b[trim(b)..]);
            a.len().cmp(&b.len()).then_with(|| a.cmp(b))
        } else {
            a.cmp(b)
        };
        if order != Ordering::Equal {
            return order;
        }
    }
    a.len().cmp(&b.len())
}

fn comic_pages(archive: &ZipArchive<File>) -> Vec<String> {
    let mut names: Vec<_> = archive
        .file_names()
        .filter(|name| {
            !name.starts_with("__MACOSX/")
                && !name.rsplit('/').next().unwrap_or("").starts_with('.')
                && image_type(&extension(Path::new(name))).is_some()
        })
        .map(str::to_owned)
        .collect();
    names.sort_by(|a, b| natural_order(a, b));
    names
}

pub fn inventory(root: &Path, kind: Kind) -> io::Result<Vec<Entry>> {
    let mut paths = vec![root.to_owned()];
    let mut results = Vec::new();
    while let Some(dir) = paths.pop() {
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let path = entry.path();
            let ext = extension(&path);
            let ty = entry.file_type()?;
            if ty.is_dir() {
                if !crate::trash::is_trash(&path) {
                    paths.push(path);
                }
                continue;
            }
            if !ty.is_file() {
                continue;
            }
            let (Some(path_str), Some(stem)) = (
                path.to_str(),
                path.file_stem().and_then(|name| name.to_str()),
            ) else {
                continue;
            };
            let mut title = stem.to_owned();
            let metadata = entry.metadata()?;
            let details = match kind {
                Kind::Photos if image_type(&ext).is_some() && !stem.starts_with('.') => {
                    let folder = dir
                        .strip_prefix(root)
                        .unwrap_or(&dir)
                        .to_string_lossy()
                        .replace('\\', "/");
                    let album = if folder.is_empty() {
                        root.file_name()
                            .and_then(|name| name.to_str())
                            .unwrap_or("")
                            .into()
                    } else {
                        folder
                    };
                    let (taken, lat, lon) = if matches!(ext.as_str(), "jpg" | "jpeg") {
                        exif(&path).unwrap_or_default()
                    } else {
                        (None, None, None)
                    };
                    Details::Photo {
                        album,
                        taken: taken.unwrap_or_else(|| mtime(&metadata)),
                        lat,
                        lon,
                    }
                }
                Kind::Comics if ext == "cbz" => {
                    let pages = File::open(&path)
                        .ok()
                        .and_then(|file| ZipArchive::new(file).ok())
                        .map_or(0, |zip| comic_pages(&zip).len());
                    Details::Comic { pages }
                }
                Kind::Games if system(&ext).is_some() => {
                    let stripped = stem.split(['(', '[']).next().unwrap_or(stem).trim();
                    if !stripped.is_empty() {
                        title = stripped.into();
                    }
                    Details::Game {
                        ext: format!(".{ext}"),
                    }
                }
                _ => continue,
            };
            results.push(Entry {
                path: path_str.into(),
                title,
                size: metadata.len() as i64,
                details,
            });
        }
    }
    results.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(results)
}

pub fn store(
    db: &mut Connection,
    prefix: &str,
    kind: Kind,
    entries: &[Entry],
) -> rusqlite::Result<()> {
    let tx = db.transaction()?;
    let table = kind.table();
    tx.execute(
        &format!("UPDATE {table} SET missing = 1 WHERE substr(path,1,length(?1)) = ?1"),
        [prefix],
    )?;
    for entry in entries {
        match &entry.details {
            Details::Photo { album, taken, lat, lon } => tx.execute(
                "INSERT INTO photos (path,title,album,taken,lat,lon,size,added_at) VALUES (?,?,?,?,?,?,?,?)
                 ON CONFLICT(path) DO UPDATE SET title=excluded.title,album=excluded.album,taken=excluded.taken,
                     lat=excluded.lat,lon=excluded.lon,size=excluded.size,missing=0",
                params![entry.path, entry.title, album, taken, lat, lon, entry.size, now_ms()])?,
            Details::Comic { pages } => tx.execute(
                "INSERT INTO comics (path,title,pages,size,added_at) VALUES (?,?,?,?,?)
                 ON CONFLICT(path) DO UPDATE SET title=excluded.title,pages=excluded.pages,size=excluded.size,missing=0",
                params![entry.path, entry.title, *pages, entry.size, now_ms()])?,
            Details::Game { ext } => tx.execute(
                "INSERT INTO games (path,title,ext,size,added_at) VALUES (?,?,?,?,?)
                 ON CONFLICT(path) DO UPDATE SET title=excluded.title,ext=excluded.ext,size=excluded.size,missing=0",
                params![entry.path, entry.title, ext, entry.size, now_ms()])?,
        };
    }
    tx.commit()
}

/// The libraries a profile may see: none that belong to another profile, and only the chosen ones when
/// the admin picked some. With nested libraries the innermost one decides.
pub fn private_libraries(path: &str, profile: i64) -> String {
    let inside = format!("substr({path},1,length(l.path)+1) IN (l.path || '/',l.path || char(92))");
    format!("NOT EXISTS (SELECT 1 FROM libraries l WHERE l.owner_profile IS NOT NULL AND l.owner_profile <> {profile}
        AND {inside})
        AND ((SELECT library_ids FROM profiles WHERE id = {profile}) IS NULL
          OR coalesce((SELECT l.id FROM libraries l WHERE {inside} ORDER BY length(l.path) DESC LIMIT 1)
            IN (SELECT value FROM profiles, json_each(profiles.library_ids) WHERE profiles.id = {profile}), 0))")
}

pub fn category(path: &str, filter: &HashMap<String, String>) -> String {
    filter
        .get("cat")
        .and_then(|category| category.parse::<i64>().ok())
        .filter(|category| *category != 0)
        .map_or_else(String::new, |id| {
            format!(
                " AND EXISTS (SELECT 1 FROM libraries l WHERE l.category_id = {id}
            AND substr({path},1,length(l.path)+1) IN (l.path || '/',l.path || char(92)))"
            )
        })
}

pub fn url(
    auth: &Auth,
    p: Principal,
    root: &str,
    offset: i64,
    id: i64,
    ttl: i64,
    suffix: &str,
) -> String {
    let expires = now_ms() / 1000 + ttl;
    format!(
        "/api/{root}/{id}/{expires}/{}{suffix}",
        auth.sign_stream(p, offset + id, expires)
    )
}

pub async fn verify(state: &Shared, offset: i64, id: i64, exp: i64, sig: &str) -> ApiResult<()> {
    let id = offset.checked_add(id).ok_or_else(ApiError::unauthorized)?;
    let sig = sig.to_owned();
    with_db(state.clone(), move |db, state| {
        if state.auth.verify_stream(db, id, exp, &sig)? {
            Ok(())
        } else {
            Err(ApiError::unauthorized())
        }
    })
    .await
}

async fn path_for(state: Shared, kind: Kind, id: i64) -> ApiResult<PathBuf> {
    with_db(state, move |db, _| {
        let path: Option<String> = db
            .query_row(
                &format!(
                    "SELECT path FROM {} WHERE id = ? AND missing = 0",
                    kind.table()
                ),
                [id],
                |row| row.get(0),
            )
            .optional()?;
        path.map(PathBuf::from).ok_or_else(ApiError::missing)
    })
    .await
}

pub fn private_response(mut response: Response) -> Response {
    response.headers_mut().insert(
        "cache-control",
        HeaderValue::from_static("private, max-age=3600"),
    );
    response
}

async fn photos(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(filter): Query<HashMap<String, String>>,
) -> ApiResult {
    with_db(state, move |db, state| {
        let visible = private_libraries("p.path", p.profile);
        let category = category("p.path", &filter);
        let album = filter.get("album").filter(|album| !album.is_empty());
        let mut result = rows(db, &format!(
            "SELECT id,title,album,taken,lat,lon FROM photos p WHERE missing=0 AND {visible} {category}
             AND (?1 IS NULL OR album=?1) ORDER BY taken,id"), [album])?;
        for row in &mut result {
            let id = row["id"].as_i64().unwrap();
            row["thumb"] = json!(url(&state.auth, p, "photofile", PHOTO_SIGN, id, 7200, "/thumb"));
            row["full"] = json!(url(&state.auth, p, "photofile", PHOTO_SIGN, id, 7200, "/full"));
        }
        Ok(Json(json!(result)))
    }).await
}

async fn photo_albums(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(filter): Query<HashMap<String, String>>,
) -> ApiResult {
    with_db(state, move |db, state| {
        let visible = private_libraries("p.path", p.profile);
        let cover_visible = private_libraries("p2.path", p.profile);
        let category = category("p.path", &filter);
        let mut result = rows(db, &format!(
            "SELECT album,count(*) count,min(taken) first,max(taken) last,(SELECT id FROM photos p2
             WHERE p2.album=p.album AND p2.missing=0 AND {cover_visible} ORDER BY taken LIMIT 1) cover
             FROM photos p WHERE missing=0 AND {visible} {category} GROUP BY album ORDER BY max(taken) DESC"), [])?;
        for row in &mut result {
            row["cover"] = json!(url(&state.auth, p, "photofile", PHOTO_SIGN, row["cover"].as_i64().unwrap(), 7200, "/thumb"));
        }
        Ok(Json(json!(result)))
    }).await
}

async fn photo_file(
    State(state): State<Shared>,
    RoutePath((id, exp, sig, size)): RoutePath<(i64, i64, String, String)>,
) -> ApiResult<Response> {
    verify(&state, PHOTO_SIGN, id, exp, &sig).await?;
    let path = path_for(state.clone(), Kind::Photos, id).await?;
    if size == "thumb" {
        let stat = tokio::fs::metadata(&path)
            .await
            .map_err(|_| ApiError::missing())?;
        let cache = state.data_dir.join("photothumbs");
        let thumb = cache.join(format!("{id}-{}.jpg", mtime(&stat)));
        if let Ok(response) = local_file(&thumb, "image/jpeg").await {
            return Ok(private_response(response));
        }
        if let Some(bytes) = state.playback.thumbnail(&path).await {
            if tokio::fs::create_dir_all(&cache).await.is_ok() {
                let temp = cache.join(format!("{}.tmp", hex::encode(rand::random::<[u8; 16]>())));
                if tokio::fs::write(&temp, &bytes).await.is_ok()
                    && tokio::fs::rename(&temp, thumb).await.is_err()
                {
                    let _ = tokio::fs::remove_file(temp).await;
                }
            }
            return Ok(private_response(
                ([("content-type", "image/jpeg")], bytes).into_response(),
            ));
        }
    }
    Ok(private_response(
        local_file(
            &path,
            image_type(&extension(&path)).unwrap_or("application/octet-stream"),
        )
        .await?,
    ))
}

fn comic_rows(
    db: &Connection,
    p: Principal,
    category: &str,
    id: Option<i64>,
) -> ApiResult<Vec<Value>> {
    let visible = private_libraries("c.path", p.profile);
    Ok(rows(db, &format!(
        "SELECT c.id,c.title,c.path,c.pages,coalesce(p.page,0) page FROM comics c LEFT JOIN comic_progress p
         ON p.comic_id=c.id AND p.profile_id=?1 WHERE c.missing=0 AND {visible} {category}
         AND (?2 IS NULL OR c.id=?2) ORDER BY lower(c.title)"), params![p.profile, id])?)
}

async fn comics(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(filter): Query<HashMap<String, String>>,
) -> ApiResult {
    with_db(state, move |db, state| {
        let result: Vec<_> = comic_rows(db, p, &category("c.path", &filter), None)?.into_iter().map(|row| {
            let id = row["id"].as_i64().unwrap();
            let cover = (row["pages"] != 0).then(|| url(&state.auth, p, "comicfile", COMIC_SIGN, id, 21600, "/0"));
            json!({ "id": id, "title": row["title"], "pages": row["pages"], "page": row["page"], "cover": cover })
        }).collect();
        Ok(Json(json!(result)))
    }).await
}

async fn comic(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult<Response> {
    let row = with_db(state.clone(), move |db, _| {
        comic_rows(db, p, "", Some(id))?
            .pop()
            .ok_or_else(ApiError::missing)
    })
    .await?;
    if !tokio::fs::try_exists(row["path"].as_str().unwrap_or(""))
        .await
        .unwrap_or(false)
    {
        return Err(ApiError::missing());
    }
    let pages = row["pages"].as_i64().unwrap_or(0);
    if pages <= 0 {
        return Ok((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": "this comic has no readable pages" })),
        )
            .into_response());
    }
    let page = row["page"].as_i64().unwrap_or(0).min(pages - 1);
    Ok(Json(
        json!({ "id": id, "title": row["title"], "pages": pages, "page": page,
        "base": url(&state.auth, p, "comicfile", COMIC_SIGN, id, 21600, "/") }),
    )
    .into_response())
}

async fn comic_progress(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let page = body
        .and_then(|Json(body)| body["page"].as_f64())
        .ok_or_else(|| ApiError::bad("page required"))? as i64;
    with_db(state, move |db, _| {
        let row = comic_rows(db, p, "", Some(id))?.pop().ok_or_else(ApiError::missing)?;
        let page = page.clamp(0, (row["pages"].as_i64().unwrap_or(0) - 1).max(0));
        db.execute("INSERT INTO comic_progress (profile_id,comic_id,page,updated) VALUES (?,?,?,?)
            ON CONFLICT(profile_id,comic_id) DO UPDATE SET page=excluded.page,updated=excluded.updated",
            params![p.profile,id,page,now_ms()])?;
        Ok(ok())
    }).await
}

fn read_page(
    path: &Path,
    page: usize,
) -> Result<Option<(&'static str, Vec<u8>)>, zip::result::ZipError> {
    let file = File::open(path)?;
    let mut archive = ZipArchive::new(file)?;
    let pages = comic_pages(&archive);
    let Some(name) = pages.get(page) else {
        return Ok(None);
    };
    let mut entry = archive.by_name(name)?;
    if entry.size() > MAX_PAGE {
        return Err(zip::result::ZipError::InvalidArchive(
            "page exceeds size limit".into(),
        ));
    }
    let mut data = Vec::new();
    (&mut entry).take(MAX_PAGE + 1).read_to_end(&mut data)?;
    if data.len() as u64 > MAX_PAGE {
        return Err(zip::result::ZipError::InvalidArchive(
            "page exceeds size limit".into(),
        ));
    }
    Ok(Some((
        image_type(&extension(Path::new(name))).unwrap_or("image/jpeg"),
        data,
    )))
}

async fn comic_file(
    State(state): State<Shared>,
    RoutePath((id, exp, sig, page)): RoutePath<(i64, i64, String, String)>,
) -> ApiResult<Response> {
    verify(&state, COMIC_SIGN, id, exp, &sig).await?;
    let page = page.parse().map_err(|_| ApiError::missing())?;
    let path = path_for(state, Kind::Comics, id).await?;
    if !tokio::fs::try_exists(&path).await.unwrap_or(false) {
        return Err(ApiError::missing());
    }
    let data = tokio::task::spawn_blocking(move || read_page(&path, page))
        .await
        .map_err(ApiError::internal)?;
    match data {
        Ok(Some((kind, bytes))) => Ok(private_response(
            ([("content-type", kind)], bytes).into_response(),
        )),
        Ok(None) => Err(ApiError::missing()),
        Err(_) => Ok(StatusCode::UNPROCESSABLE_ENTITY.into_response()),
    }
}

fn game_rows(
    db: &Connection,
    p: Principal,
    category: &str,
    id: Option<i64>,
) -> ApiResult<Vec<Value>> {
    let visible = private_libraries("g.path", p.profile);
    Ok(rows(db, &format!(
        "SELECT g.id,g.title,g.path,g.ext,(s.game_id IS NOT NULL) has_state FROM games g LEFT JOIN game_states s
         ON s.game_id=g.id AND s.profile_id=?1 WHERE g.missing=0 AND {visible} {category}
         AND (?2 IS NULL OR g.id=?2) ORDER BY lower(g.title)"), params![p.profile, id])?)
}

fn game_json(auth: &Auth, p: Principal, row: &Value) -> Option<Value> {
    let id = row["id"].as_i64()?;
    let ext = row["ext"].as_str()?;
    let (core, system) = self::system(ext.strip_prefix('.')?)?;
    Some(
        json!({ "id": id, "title": row["title"], "core": core, "system": system, "hasState": row["has_state"] != 0,
        "rom": url(auth, p, "gamefile", GAME_SIGN, id, 21600, ext) }),
    )
}

async fn games(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(filter): Query<HashMap<String, String>>,
) -> ApiResult {
    with_db(state, move |db, state| {
        let result: Vec<_> = game_rows(db, p, &category("g.path", &filter), None)?
            .iter()
            .filter_map(|row| game_json(&state.auth, p, row))
            .collect();
        Ok(Json(json!(result)))
    })
    .await
}

async fn game(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult {
    let row = with_db(state.clone(), move |db, _| {
        game_rows(db, p, "", Some(id))?
            .pop()
            .ok_or_else(ApiError::missing)
    })
    .await?;
    if !tokio::fs::try_exists(row["path"].as_str().unwrap_or(""))
        .await
        .unwrap_or(false)
    {
        return Err(ApiError::missing());
    }
    game_json(&state.auth, p, &row)
        .map(Json)
        .ok_or_else(ApiError::missing)
}

async fn game_state(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult {
    with_db(state, move |db, _| {
        if game_rows(db, p, "", Some(id))?.is_empty() {
            return Err(ApiError::missing());
        }
        let data: Vec<u8> = db
            .query_row(
                "SELECT data FROM game_states WHERE profile_id = ? AND game_id = ?",
                params![p.profile, id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(ApiError::missing)?;
        Ok(Json(json!({ "data": STANDARD.encode(data) })))
    })
    .await
}

async fn save_game(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let encoded = body
        .and_then(|Json(body)| body["data"].as_str().map(str::to_owned))
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ApiError::bad("data (base64) required"))?;
    let data = STANDARD
        .decode(encoded)
        .ok()
        .filter(|bytes| !bytes.is_empty() && bytes.len() <= MAX_STATE)
        .ok_or_else(|| ApiError::bad("state is empty or too large"))?;
    with_db(state, move |db, _| {
        if game_rows(db, p, "", Some(id))?.is_empty() { return Err(ApiError::missing()); }
        db.execute("INSERT INTO game_states (profile_id,game_id,data,updated) VALUES (?,?,?,?)
            ON CONFLICT(profile_id,game_id) DO UPDATE SET data=excluded.data,updated=excluded.updated",
            params![p.profile,id,data,now_ms()])?;
        Ok(ok())
    }).await
}

async fn rom(
    State(state): State<Shared>,
    RoutePath((id, exp, sig)): RoutePath<(i64, i64, String)>,
) -> ApiResult<Response> {
    let (sig, _) = sig
        .rsplit_once('.')
        .filter(|(_, ext)| system(ext).is_some())
        .ok_or_else(ApiError::unauthorized)?;
    verify(&state, GAME_SIGN, id, exp, sig).await?;
    let path = path_for(state, Kind::Games, id).await?;
    Ok(private_response(
        local_file(&path, "application/octet-stream").await?,
    ))
}

use std::{
    collections::{HashMap, HashSet},
    env,
    sync::LazyLock,
};

use axum::{
    Extension, Json,
    extract::{Path, Query, State},
    http::Method,
    routing::{get, post, put},
};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use crate::{
    account::library_only,
    admin::CLIENT,
    auth::Principal,
    catalog::{items, title_similarity, visibility},
    db::{rows, setting},
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
    scanner::{apply_edits, normalize_title},
};

const NO_KEY: &str = "No TMDB key. Add one in Settings, API keys.";
static POSTER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^/[a-z0-9_.-]{1,80}\.(jpg|jpeg|png|webp)$").unwrap());
const COLUMNS: &[(&str, &str)] = &[
    ("title", "title"),
    ("year", "year"),
    ("overview", "overview"),
    ("poster", "poster"),
    ("showKey", "show_key"),
];

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile};
    api.route("/metadata/refresh", Method::POST, Adults, post(refresh));
    api.route("/tmdb/search", Method::GET, Adults, get(search));
    api.route("/media/{id}/match", Method::PUT, Adults, put(manual_match));
    api.route("/media/{id}/edits", Method::GET, Profile, get(edits));
    api.route("/media/{id}/edits", Method::PUT, Adults, put(update_edits));
    api.route("/media/{id}/merge", Method::POST, Adults, post(merge));
    api.route("/media/{id}/split", Method::POST, Adults, post(split));
    api.route("/people", Method::GET, Profile, get(people));
}

pub fn key(db: &Connection) -> rusqlite::Result<Option<String>> {
    if let Some(key) = env::var("TMDB_API_KEY")
        .ok()
        .filter(|value| !value.is_empty())
    {
        Ok(Some(key))
    } else {
        Ok(setting(db, "tmdb_api_key")?.filter(|key| !key.is_empty()))
    }
}

pub async fn get_tmdb(key: &str, route: &str, query: &[(&str, String)]) -> ApiResult<Value> {
    let request = CLIENT
        .get(format!("https://api.themoviedb.org/3/{route}"))
        .query(query);
    let request = if key.len() > 40 {
        request.bearer_auth(key)
    } else {
        request.query(&[("api_key", key)])
    };
    let mut response = request
        .send()
        .await
        .map_err(|_| ApiError::upstream("TMDB is unavailable"))?;
    if !response.status().is_success() {
        return Err(ApiError::upstream(format!(
            "TMDB {}",
            response.status().as_u16()
        )));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| ApiError::upstream("TMDB response was interrupted"))?
    {
        if bytes.len() + chunk.len() > 8 << 20 {
            return Err(ApiError::upstream("TMDB response was too large"));
        }
        bytes.extend(chunk);
    }
    serde_json::from_slice(&bytes)
        .map_err(|_| ApiError::upstream("TMDB returned an invalid response"))
}

pub async fn search_tmdb(
    key: &str,
    tv: bool,
    title: &str,
    year: Option<i64>,
) -> ApiResult<Vec<Value>> {
    let mut query = vec![("query", title.to_owned())];
    if let Some(year) = year.filter(|year| *year != 0) {
        query.push((
            if tv { "first_air_date_year" } else { "year" },
            year.to_string(),
        ));
    }
    let mut result = get_tmdb(key, if tv { "search/tv" } else { "search/movie" }, &query).await?;
    Ok(result["results"]
        .take()
        .as_array()
        .cloned()
        .unwrap_or_default())
}

pub async fn get_details(key: &str, tv: bool, id: i64) -> ApiResult<Value> {
    let suffix = if tv { "tv" } else { "movie" };
    let append = if tv {
        "credits,content_ratings"
    } else {
        "credits,release_dates"
    };
    get_tmdb(
        key,
        &format!("{suffix}/{id}"),
        &[("append_to_response", append.into())],
    )
    .await
}

pub fn year(row: &Value) -> Option<i64> {
    row["release_date"]
        .as_str()
        .or_else(|| row["first_air_date"].as_str())?
        .get(..4)?
        .parse()
        .ok()
        .filter(|year| *year != 0)
}

fn list(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn certification(source: &Value) -> Option<&str> {
    let us = |key| list(&source[key]["results"]).find(|row| row["iso_3166_1"] == "US");
    us("release_dates")
        .and_then(|row| {
            list(&row["release_dates"]).find_map(|row| {
                row["certification"]
                    .as_str()
                    .filter(|value| !value.is_empty())
            })
        })
        .or_else(|| {
            us("content_ratings")?
                .get("rating")?
                .as_str()
                .filter(|value| !value.is_empty())
        })
}

fn person(row: &Value, role: &str) -> Value {
    let mut person = json!({ "name": row["name"], "role": role });
    if !row["id"].is_null() {
        person["id"] = row["id"].clone();
    }
    if !row["profile_path"].is_null() {
        person["photo"] = row["profile_path"].clone();
    }
    person
}

pub fn parse_details(source: &Value) -> Value {
    let mut cast: Vec<_> = list(&source["credits"]["cast"]).collect();
    cast.sort_by_key(|row| row["order"].as_i64().unwrap_or(99));
    let cast: Vec<_> = cast
        .into_iter()
        .take(15)
        .map(|row| person(row, row["character"].as_str().unwrap_or("")))
        .collect();
    let mut seen = HashSet::new();
    let crew: Vec<_> = list(&source["credits"]["crew"])
        .filter_map(|row| {
            let job = row["job"].as_str()?;
            let name = row["name"].as_str()?;
            (matches!(
                job,
                "Director" | "Writer" | "Screenplay" | "Producer" | "Original Music Composer"
            ) && seen.insert((name, job)))
            .then(|| person(row, job))
        })
        .take(12)
        .collect();
    let studios: Vec<_> = list(&source["production_companies"])
        .map(|row| {
            let mut studio = json!({ "name": row["name"] });
            if !row["logo_path"].is_null() {
                studio["logo"] = row["logo_path"].clone();
            }
            studio
        })
        .collect();
    let mut metadata = json!({ "title": source["title"].as_str().unwrap_or(""), "cast": cast, "crew": crew, "studios": studios,
        "genres": list(&source["genres"]).filter_map(|item| item["name"].as_str()).collect::<Vec<_>>() });
    for (name, value) in [
        ("tagline", &source["tagline"]),
        ("overview", &source["overview"]),
        ("votes", &source["vote_count"]),
        ("language", &source["original_language"]),
        ("collection", &source["belongs_to_collection"]["name"]),
        ("poster", &source["poster_path"]),
        ("backdrop", &source["backdrop_path"]),
    ] {
        if !value.is_null() && value != "" && value != 0 {
            metadata[name] = value.clone();
        }
    }
    if let Some(rating) = source["vote_average"]
        .as_f64()
        .filter(|rating| *rating != 0.0)
    {
        metadata["rating"] = json!((rating * 10.0).round() / 10.0);
    }
    if let Some(value) = certification(source) {
        metadata["certification"] = json!(value);
    }
    if let Some(runtime) = source["runtime"]
        .as_i64()
        .filter(|runtime| *runtime != 0)
        .or_else(|| source["episode_run_time"][0].as_i64())
    {
        metadata["runtimeMin"] = json!(runtime);
    }
    metadata
}

#[derive(Clone)]
struct Hit {
    tmdb_id: i64,
    year: Option<i64>,
    meta: Value,
    fallback: Value,
}

fn fill(db: &Connection, id: i64, hit: &Hit) -> rusqlite::Result<()> {
    let m = &hit.meta;
    db.execute("UPDATE media AS m SET tmdb_id=?, poster=coalesce(edits.poster,?), backdrop=?,
        overview=coalesce(edits.overview,?), tagline=?, rating=?, votes=?, language=?,
        certification=?, collection=?, genres=?, meta=?, year=coalesce(edits.year,m.year,?),
        title=coalesce(edits.title,CASE WHEN m.kind='video' AND m.season IS NULL AND m.lib_type IS NULL
            THEN nullif(?,'') END,m.title), show_key=coalesce(edits.show_key,m.show_key)
        FROM (SELECT item, title, year, poster, overview, show_key FROM (SELECT ? AS item)
            LEFT JOIN media_edits ON media_id=item) AS edits WHERE m.id=edits.item",
        params![hit.tmdb_id, m["poster"].as_str().or(hit.fallback["poster_path"].as_str()), m["backdrop"].as_str(),
            m["overview"].as_str().or(hit.fallback["overview"].as_str()), m["tagline"].as_str(), m["rating"].as_f64(), m["votes"].as_i64(),
            m["language"].as_str(), m["certification"].as_str(), m["collection"].as_str(), m["genres"].to_string(), m.to_string(),
            hit.year, m["title"].as_str(), id])?;
    Ok(())
}

fn match_key(tv: bool, group: &str, year: Option<i64>) -> String {
    format!(
        "{}|{group}|{}",
        if tv { "tv" } else { "movie" },
        year.map_or_else(String::new, |year| year.to_string())
    )
}

async fn search(
    State(state): State<Shared>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let key = with_db(state, |db, _| key(db)?.ok_or_else(|| ApiError::bad(NO_KEY))).await?;
    let title = query.get("q").map_or("", |value| value.trim());
    if title.is_empty() {
        return Err(ApiError::bad("q required"));
    }
    let mut results = search_tmdb(
        &key,
        query.get("type").is_some_and(|value| value == "tv"),
        title,
        query.get("year").and_then(|value| value.parse().ok()),
    )
    .await?;
    results.truncate(10);
    Ok(Json(json!(results)))
}

async fn refresh(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    refresh_metadata(state, search_tmdb, get_details).await
}

/// Gives new library titles their posters and descriptions, when a TMDB key is set.
pub async fn update(state: &Shared) {
    let _ = refresh_metadata(state.clone(), search_tmdb, get_details).await;
}

/// The film that a loosely named video is. A wrong poster is worse than none, so the whole name
/// has to match, and the year too when there is one.
pub fn same_film<'a>(results: &'a [Value], title: &str, wanted: Option<i64>) -> Option<&'a Value> {
    let title = crate::scanner::normalize_title(title);
    let mut same = results.iter().filter(|film| {
        ["title", "original_title"].iter().any(|name| {
            film[*name]
                .as_str()
                .is_some_and(|name| crate::scanner::normalize_title(name) == title)
        }) && wanted.is_none_or(|wanted| year(film).is_some_and(|year| (year - wanted).abs() <= 1))
    });
    let first = same.next()?;
    // Without a year, two films with one name cannot be told apart.
    (wanted.is_some() || same.next().is_none()).then_some(first)
}

async fn refresh_metadata(
    state: Shared,
    search_provider: impl AsyncFn(&str, bool, &str, Option<i64>) -> ApiResult<Vec<Value>>,
    fetch_details: impl AsyncFn(&str, bool, i64) -> ApiResult<Value>,
) -> ApiResult {
    let _guard = state.metadata_lock.lock().await;
    let (key, pending, previous) = with_db(state.clone(), |db, _| {
        Ok((key(db)?.ok_or_else(|| ApiError::bad(NO_KEY))?,
            rows(db, "SELECT id,path,title,year,season,show_key FROM media WHERE kind='video' AND missing=0 AND tmdb_id IS NULL AND lib_type IS NULL LIMIT 100", [])?,
            rows(db, "SELECT DISTINCT tmdb_id FROM media WHERE kind='video' AND season IS NULL AND lib_type IS NULL AND tmdb_id>0
                AND meta IS NOT NULL AND json_valid(meta) AND json_extract(meta,'$.title') IS NULL LIMIT 30", [])?))
    }).await?;
    for id in previous.iter().filter_map(|row| row["tmdb_id"].as_i64()) {
        if let Ok(details) = fetch_details(&key, false, id).await {
            with_db(state.clone(), move |db, _| {
                db.execute("UPDATE media SET meta=json_set(meta,'$.title',?) WHERE tmdb_id=? AND season IS NULL
                    AND lib_type IS NULL AND json_valid(meta)", params![details["title"].as_str().unwrap_or(""), id])?;
                Ok(())
            }).await?;
        }
    }
    let mut resolved = HashMap::<String, Option<Hit>>::new();
    let mut matched = 0;
    let mut unmatched = 0;
    for row in pending {
        let tv = !row["season"].is_null();
        let release = row["year"].as_i64();
        let title = row["title"].as_str().unwrap_or("");
        let group = row["show_key"].as_str().unwrap_or("");
        let lookup = match_key(tv, group, release);
        if !resolved.contains_key(&lookup) {
            let lookup_db = lookup.clone();
            let override_id = with_db(state.clone(), move |db, _| {
                Ok(db
                    .query_row(
                        "SELECT tmdb_id FROM match_overrides WHERE k=?",
                        [lookup_db],
                        |row| row.get::<_, i64>(0),
                    )
                    .optional()?)
            })
            .await?;
            let search = if let Some(id) = override_id {
                Some(json!({ "id": id }))
            } else {
                let want = normalize_title(title);
                let mut best: Option<(f64, Value)> = None;
                for candidate in search_provider(&key, tv, title, release).await? {
                    let found = candidate["title"]
                        .as_str()
                        .or(candidate["name"].as_str())
                        .unwrap_or("");
                    let mut score = title_similarity(&want, &normalize_title(found));
                    if let (Some(expected), Some(actual)) = (release, year(&candidate)) {
                        score += if expected == actual { 0.1 } else { -0.15 };
                    }
                    if score >= 0.8 && best.as_ref().is_none_or(|(best, _)| score > *best) {
                        best = Some((score, candidate));
                    }
                }
                best.map(|(_, candidate)| candidate)
            };
            let hit = if let Some((id, fallback)) =
                search.and_then(|row| Some((row["id"].as_i64()?, row)))
            {
                let details = fetch_details(&key, tv, id).await?;
                Some(Hit {
                    tmdb_id: id,
                    year: year(&fallback).or_else(|| year(&details)),
                    meta: parse_details(&details),
                    fallback,
                })
            } else {
                None
            };
            resolved.insert(lookup.clone(), hit);
        }
        let hit = resolved.get(&lookup).cloned().flatten();
        let applied = with_db(state.clone(), move |db, _| {
            let id = row["id"].as_i64().unwrap();
            let still_exists: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM media WHERE id=? AND path=? AND tmdb_id IS NULL
                AND year IS ? AND show_key IS ? AND missing=0 AND lib_type IS NULL)",
                params![
                    id,
                    row["path"].as_str(),
                    row["year"].as_i64(),
                    row["show_key"].as_str()
                ],
                |row| row.get(0),
            )?;
            if !still_exists {
                return Ok(None);
            }
            if let Some(hit) = hit {
                fill(db, id, &hit)?;
                Ok(Some(true))
            } else {
                db.execute("UPDATE media SET tmdb_id=0 WHERE id=?", [id])?;
                Ok(Some(false))
            }
        })
        .await?;
        match applied {
            Some(true) => matched += 1,
            Some(false) => unmatched += 1,
            None => {}
        }
    }
    with_db(state.clone(), move |db, _| {
        apply_edits(db)?;
        Ok(Json(json!({ "matched": matched, "unmatched": unmatched })))
    })
    .await
}

async fn manual_match(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(value)| value);
    let tmdb_id = if body["tmdbId"].is_null() {
        None
    } else {
        Some(
            body["tmdbId"]
                .as_i64()
                .filter(|id| *id > 0)
                .ok_or_else(|| ApiError::bad("bad tmdbId"))?,
        )
    };
    let _guard = state.metadata_lock.lock().await;
    let (key, group) = with_db(state.clone(), move |db, _| {
        let key = if tmdb_id.is_some() {
            Some(key(db)?.ok_or_else(|| ApiError::bad(NO_KEY))?)
        } else {
            None
        };
        let group = rows(
            db,
            "SELECT season,show_key,year FROM media WHERE id=?",
            [id],
        )?
        .pop()
        .ok_or_else(ApiError::missing)?;
        Ok((key, group))
    })
    .await?;
    let tv = !group["season"].is_null();
    let release = group["year"].as_i64();
    let show = group["show_key"].as_str().unwrap_or("").to_owned();
    let label = match_key(tv, &show, release);
    let hit = if let (Some(id), Some(key)) = (tmdb_id, key) {
        let details = get_details(&key, tv, id).await?;
        Some(Hit {
            tmdb_id: id,
            year: year(&details),
            meta: parse_details(&details),
            fallback: Value::Null,
        })
    } else {
        None
    };
    with_db(state.clone(), move |db, _| {
        let tx = db.transaction()?;
        let members = rows(&tx, "SELECT id FROM media WHERE kind='video' AND show_key=? AND (season IS NOT NULL)=? AND year IS ?",
            params![show,tv,release])?;
        if let Some(hit) = hit {
            tx.execute("INSERT INTO match_overrides (k,tmdb_id) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET tmdb_id=excluded.tmdb_id",
                params![label,hit.tmdb_id])?;
            for member in members.iter().filter_map(|row| row["id"].as_i64()) { fill(&tx, member, &hit)?; }
            apply_edits(&tx)?;
        } else {
            tx.execute("DELETE FROM match_overrides WHERE k=?", [label])?;
            for member in members.iter().filter_map(|row| row["id"].as_i64()) {
                tx.execute("UPDATE media SET tmdb_id=NULL WHERE id=?", [member])?;
            }
        }
        tx.commit()?;
        Ok(Json(json!({ "updated": members.len() })))
    }).await
}

fn edit_row(db: &Connection, id: i64) -> rusqlite::Result<Value> {
    Ok(rows(
        db,
        "SELECT title,year,overview,poster,show_key showKey FROM media_edits WHERE media_id=?",
        [id],
    )?
    .pop()
    .unwrap_or_else(|| json!({})))
}

fn persist_edits(db: &Connection, id: i64, fields: &Value) -> ApiResult<()> {
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM media WHERE id=?)",
        [id],
        |row| row.get::<_, bool>(0),
    )? {
        return Err(ApiError::missing());
    }
    db.execute(
        "INSERT OR IGNORE INTO media_edits (media_id) VALUES (?)",
        [id],
    )?;
    for (key, column) in COLUMNS {
        if let Some(value) = fields.get(key) {
            let sql = format!("UPDATE media_edits SET {column}=? WHERE media_id=?");
            if *key == "year" {
                db.execute(&sql, params![value.as_i64(), id])?;
            } else {
                db.execute(&sql, params![value.as_str(), id])?;
            }
        }
    }
    db.execute("DELETE FROM media_edits WHERE media_id=? AND title IS NULL AND year IS NULL AND overview IS NULL
        AND poster IS NULL AND show_key IS NULL", [id])?;
    apply_edits(db)?;
    Ok(())
}

async fn edits(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    library_only(p)?;
    with_db(state, move |db, _| Ok(Json(edit_row(db, id)?))).await
}

async fn update_edits(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let mut body = body.map_or(Value::Null, |Json(body)| body);
    let fields = body
        .as_object_mut()
        .ok_or_else(|| ApiError::bad("expected an object"))?;
    for (key, value) in fields.iter_mut() {
        if !COLUMNS.iter().any(|(known, _)| *known == key) {
            return Err(ApiError::bad(format!("unknown field {key}")));
        }
        if value.is_null() {
            continue;
        }
        let bounded = |max| {
            value
                .as_str()
                .filter(|value| value.encode_utf16().count() <= max)
        };
        let valid = match key.as_str() {
            "title" => {
                if let Some(title) = bounded(200)
                    .map(str::trim)
                    .filter(|title| !title.is_empty())
                {
                    *value = json!(title);
                    true
                } else {
                    false
                }
            }
            "year" => value
                .as_i64()
                .is_some_and(|year| (1880..=2200).contains(&year)),
            "overview" => bounded(5000).is_some(),
            "poster" => value.as_str().is_some_and(|value| POSTER.is_match(value)),
            "showKey" => bounded(200).is_some_and(|value| !value.is_empty()),
            _ => false,
        };
        if !valid {
            return Err(ApiError::bad(if key == "poster" {
                "bad poster (expected a TMDB image path like /abc.jpg)".into()
            } else {
                format!("bad {key}")
            }));
        }
    }
    with_db(state, move |db, _| {
        let tx = db.transaction()?;
        persist_edits(&tx, id, &body)?;
        let result = edit_row(&tx, id)?;
        tx.commit()?;
        Ok(Json(result))
    })
    .await
}

async fn merge(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let target = body
        .and_then(|Json(body)| body["into"].as_i64())
        .filter(|target| *target != id)
        .ok_or_else(ApiError::missing)?;
    with_db(state, move |db, _| {
        let tx = db.transaction()?;
        let target = rows(&tx, "SELECT show_key,year FROM media WHERE id=?", [target])?
            .pop()
            .ok_or_else(ApiError::missing)?;
        let mut fields = json!({ "showKey": target["show_key"] });
        if !target["year"].is_null() {
            fields["year"] = target["year"].clone();
        }
        persist_edits(&tx, id, &fields)?;
        tx.commit()?;
        Ok(ok())
    })
    .await
}

async fn split(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    library_only(p)?;
    with_db(state, move |db, _| {
        let tx = db.transaction()?;
        persist_edits(&tx, id, &json!({ "showKey": format!("split-{id}") }))?;
        tx.commit()?;
        Ok(ok())
    })
    .await
}

async fn people(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let name = query.get("name").map_or("", |name| name.trim()).to_owned();
    if name.is_empty() {
        return Err(ApiError::bad("name required"));
    }
    let person_id = query
        .get("id")
        .and_then(|id| id.parse::<i64>().ok())
        .filter(|id| *id > 0);
    let db_name = name.clone();
    let (key, mut bio) = with_db(state.clone(), move |db, _| {
        Ok((
            key(db)?,
            rows(
                db,
                "SELECT bio,born,place FROM person_bio WHERE name=?",
                [db_name],
            )?
            .pop(),
        ))
    })
    .await?;
    if let Some(key) = key.filter(|_| bio.is_none()) {
        let id = match person_id {
            Some(id) => Some(id),
            None => get_tmdb(&key, "search/person", &[("query", name.clone())])
                .await
                .ok()
                .and_then(|row| row["results"][0]["id"].as_i64()),
        };
        if let Some(id) = id
            && let Ok(row) = get_tmdb(&key, &format!("person/{id}"), &[]).await
        {
            let record = json!({ "bio": row["biography"].as_str().unwrap_or(""), "born": row["birthday"], "place": row["place_of_birth"] });
            let (key, copy) = (name.clone(), record.clone());
            with_db(state.clone(), move |db, _| {
                db.execute(
                    "INSERT OR REPLACE INTO person_bio (name,bio,born,place) VALUES (?,?,?,?)",
                    params![
                        key,
                        copy["bio"].as_str(),
                        copy["born"].as_str(),
                        copy["place"].as_str()
                    ],
                )?;
                Ok(())
            })
            .await?;
            bio = Some(record);
        }
    }
    with_db(state, move |db, _| {
        let credit_match = "m.meta IS NOT NULL AND json_valid(m.meta) AND EXISTS (SELECT 1 FROM json_each(m.meta,'$.cast') c
            WHERE json_extract(c.value,'$.name')=?1 UNION ALL SELECT 1 FROM json_each(m.meta,'$.crew') c
            WHERE json_extract(c.value,'$.name')=?1)";
        let movies = items(db, p.profile, &format!("AND m.kind='video' AND m.season IS NULL AND {credit_match} ORDER BY m.title"), [&name])?;
        let visible = visibility(db, p.profile)?;
        let shows = rows(db, &format!("SELECT m.show_key key,min(title) title,max(poster) poster FROM media m
            WHERE m.missing=0 AND {visible} AND m.kind='video' AND m.season IS NOT NULL AND {credit_match} GROUP BY m.show_key ORDER BY title"), [&name])?;
        let bio = bio.unwrap_or(Value::Null);
        Ok(Json(json!({ "name": name, "bio": bio["bio"].as_str().unwrap_or(""), "born": bio["born"], "place": bio["place"],
            "movies": movies, "shows": shows })))
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn interrupted_refresh_preserves_edits_and_retries_the_unmatched_item() {
        let work = tempfile::tempdir().unwrap();
        let state = crate::tests::app_state(&work);
        {
            let db = state.db.lock().unwrap();
            db.execute_batch(
                "INSERT INTO settings(k,v) VALUES ('tmdb_api_key','fixture-only');
                 UPDATE media SET title='Pinned title', overview='Pinned overview',
                    poster='/pinned.jpg', show_key='first' WHERE id=1;
                 INSERT INTO media_edits(media_id,title,overview,poster)
                    VALUES (1,'Pinned title','Pinned overview','/pinned.jpg');
                 INSERT INTO media(id,path,title,kind,size,show_key)
                    VALUES (2,'second.mp4','Second','video',10,'second');",
            )
            .unwrap();
        }
        let result = refresh_metadata(
            state.clone(),
            async |_, tv, title, _| {
                assert!(!tv);
                if title == "Second" {
                    Err(ApiError::upstream("TMDB 503"))
                } else {
                    Ok(vec![json!({ "id": 77, "title": title })])
                }
            },
            async |_, _, id| {
                assert_eq!(id, 77);
                Ok(json!({
                    "title": "Provider movie",
                    "overview": "Provider overview",
                    "poster_path": "/provider.jpg",
                    "release_date": "2024-01-01",
                }))
            },
        )
        .await;
        assert!(result.is_err());
        {
            let db = state.db.lock().unwrap();
            let first = rows(&db, "SELECT title,overview,poster,tmdb_id,year,json_extract(meta,'$.title') AS provider FROM media WHERE id=1", []).unwrap();
            assert_eq!(
                first,
                vec![json!({
                    "title": "Pinned title", "overview": "Pinned overview", "poster": "/pinned.jpg",
                    "tmdb_id": 77, "year": 2024, "provider": "Provider movie",
                })]
            );
            assert_eq!(
                rows(&db, "SELECT tmdb_id FROM media WHERE id=2", []).unwrap(),
                vec![json!({ "tmdb_id": null })]
            );
        }
        let result = refresh_metadata(
            state.clone(),
            async |_, _, title, _| {
                assert_eq!(title, "Second");
                Ok(vec![json!({ "id": 78, "title": title })])
            },
            async |_, _, id| {
                assert_eq!(id, 78);
                Ok(json!({ "title": "Second from provider", "poster_path": "/second.jpg" }))
            },
        )
        .await
        .unwrap();
        assert_eq!(result.0, json!({ "matched": 1, "unmatched": 0 }));
        let db = state.db.lock().unwrap();
        let second = rows(&db, "SELECT title,poster,tmdb_id FROM media WHERE id=2", []).unwrap();
        assert_eq!(
            second,
            vec![
                json!({ "title": "Second from provider", "poster": "/second.jpg", "tmdb_id": 78 })
            ]
        );
    }
}

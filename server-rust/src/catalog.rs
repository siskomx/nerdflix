use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use axum::{
    Extension, Json,
    extract::{Path, Query, State},
    http::Method,
    routing::{delete, get, post, put},
};
use nerdflix_library_core::client_actions::{series_target, spotlight_id, title_presentation};
use rusqlite::{
    Connection, OptionalExtension, Params, params, params_from_iter, types::Value as SqlValue,
};
use serde_json::{Value, json};

use crate::{
    account::{RATING_LADDER, library_only},
    auth::{Principal, now_ms},
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
    playback::{playback_row, signed_url},
    taste,
};

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile};
    api.route("/home", Method::GET, Profile, get(home));
    api.route("/videos/{kind}", Method::GET, Profile, get(side_videos));
    api.route("/movies", Method::GET, Profile, get(movies));
    api.route("/movies/facets", Method::GET, Profile, get(movie_facets));
    api.route("/search", Method::GET, Profile, get(search));
    api.route("/shows", Method::GET, Profile, get(shows));
    api.route("/shows/{key}", Method::GET, Profile, get(show));
    api.route("/music/albums", Method::GET, Profile, get(albums));
    api.route("/music/albums/{key}", Method::GET, Profile, get(album));
    api.route("/categories", Method::GET, Profile, get(categories));
    api.route("/libraries", Method::GET, Profile, get(libraries));
    api.route("/media/{id}", Method::GET, Profile, get(details));
    api.route("/media/{id}/next", Method::GET, Profile, get(next));
    api.route("/media/{id}/progress", Method::PUT, Profile, put(progress));
    api.route("/media/{id}/watched", Method::POST, Profile, post(watched));
    api.route("/media/{id}/markers", Method::GET, Profile, get(markers));
    api.route(
        "/media/{id}/markers",
        Method::PUT,
        Adults,
        put(update_markers),
    );
    api.route("/history", Method::GET, Profile, get(history));
    api.route("/history", Method::DELETE, Adults, delete(clear_history));
    api.route(
        "/history/{id}",
        Method::DELETE,
        Profile,
        delete(remove_history),
    );
    api.route("/continue", Method::GET, Profile, get(resume));
    api.route("/watchlist", Method::GET, Profile, get(watchlist));
    api.route("/watchlist/{id}", Method::PUT, Profile, put(add_watch));
    api.route(
        "/watchlist/{id}",
        Method::DELETE,
        Profile,
        delete(remove_watch),
    );
}

pub fn visibility(db: &Connection, profile: i64) -> rusqlite::Result<String> {
    Ok(format!(
        "m.lib_type IS NULL AND {}",
        visible_content(db, profile)?
    ))
}

pub fn visible_content(db: &Connection, profile: i64) -> rusqlite::Result<String> {
    let restrictions = rows(
        db,
        "SELECT max_rating, libraries FROM profiles WHERE id = ?",
        [profile],
    )?;
    let mut terms = Vec::new();
    if let Some(r) = restrictions.first() {
        if let Some(types) = decode(&r["libraries"], Value::Null).as_array() {
            for (ty, clause) in [
                ("movies", "NOT (m.kind = 'video' AND m.season IS NULL)"),
                ("shows", "m.season IS NULL"),
                ("music", "m.kind <> 'audio'"),
            ] {
                if !types.iter().any(|value| value == ty) {
                    terms.push(clause.into());
                }
            }
        }
        if let Some(max) = r["max_rating"].as_str().filter(|rating| !rating.is_empty()) {
            let allowed = RATING_LADDER
                .iter()
                .position(|ratings| ratings.contains(&max))
                .map(|cap| {
                    RATING_LADDER[..=cap]
                        .iter()
                        .flat_map(|ratings| ratings.iter().map(|rating| format!("'{rating}'")))
                        .collect::<Vec<_>>()
                        .join(",")
                })
                .unwrap_or_else(|| "''".into());
            terms.push(format!(
                "(m.kind = 'audio' OR m.certification IN ({allowed}))"
            ));
        }
    }
    terms.push(crate::content::private_libraries("m.path", profile));
    Ok(terms.join(" AND "))
}

async fn side_videos(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(kind): Path<String>,
    Query(filter): Query<HashMap<String, String>>,
) -> ApiResult {
    let (kind, order) = match kind.as_str() {
        "music" => (
            "musicvideos",
            "lower(coalesce(m.artist,'')),lower(m.title),m.id",
        ),
        "home" => ("homevideos", "coalesce(m.taken,m.added_at) DESC,m.id"),
        _ => return Err(ApiError::missing()),
    };
    with_db(state,move|db,_|{
        let visible=visible_content(db,p.profile)?;
        let category=category_term(&filter);
        let select=items_sql(p.profile);
        let mut output=Vec::new();
        for row in rows(db,&format!("{select} WHERE m.missing=0 AND m.kind='video' AND m.lib_type=? AND {visible} {category} ORDER BY {order}"),[kind])?{
            let mut video=item(&row);
            let track=if kind=="musicvideos"{
                let found=rows(db,&format!("SELECT m.id FROM media m WHERE m.kind='audio' AND m.missing=0 AND lower(m.artist)=lower(?)
                    AND lower(m.title)=lower(?) AND {visible} LIMIT 1"),params![row["artist"].as_str(),row["title"].as_str()])?;
                found.first().and_then(|row|row["id"].as_i64())
            }else{None};
            video["trackId"]=json!(track);
            output.push(video);
        }
        Ok(Json(json!(output)))
    }).await
}

fn category_term(filter: &HashMap<String, String>) -> String {
    crate::content::category("m.path", filter)
}

fn decode(value: &Value, fallback: Value) -> Value {
    value
        .as_str()
        .and_then(|text| serde_json::from_str(text).ok())
        .unwrap_or(fallback)
}

fn items_sql(profile: i64) -> String {
    format!(
        "SELECT m.*, p.pos AS pos, p.duration AS pdur, p.watched AS watched, p.updated AS pupdated,
      (w.media_id IS NOT NULL) AS wl FROM media m
      LEFT JOIN progress p ON p.media_id = m.id AND p.profile_id = {profile}
      LEFT JOIN watchlist w ON w.media_id = m.id AND w.profile_id = {profile}"
    )
}

fn resolution(row: &Value) -> Option<&'static str> {
    let (w, h) = (
        row["width"].as_i64().unwrap_or(0),
        row["height"].as_i64().unwrap_or(0),
    );
    match (w, h) {
        (0, 0) => None,
        (3000.., _) | (_, 2000..) => Some("2160p"),
        (1800.., _) | (_, 1000..) => Some("1080p"),
        (1200.., _) | (_, 700..) => Some("720p"),
        _ => Some("SD"),
    }
}

fn item(row: &Value) -> Value {
    let kind = if row["kind"] == "audio" {
        "track"
    } else if row["season"].is_null() {
        "movie"
    } else {
        "episode"
    };
    let mut value = json!({
        "id": row["id"], "type": kind, "title": row["title"], "year": row["year"], "season": row["season"],
        "episode": row["episode"], "poster": row["poster"], "backdrop": row["backdrop"], "overview": row["overview"],
        "duration": if row["duration"].is_null() { &row["pdur"] } else { &row["duration"] },
        "rating": row["rating"], "genres": decode(&row["genres"], json!([])), "certification": row["certification"],
        "language": row["language"], "resolution": resolution(row), "artist": row["artist"], "album": row["album"],
        "track": row["track"], "watchlist": row["wl"].as_i64() == Some(1),
    });
    if kind == "episode" {
        value["showKey"] = row["show_key"].clone();
    }
    if let Some(id) = row["tmdb_id"].as_i64().filter(|id| *id > 0) {
        value["tmdbId"] = json!(id);
    }
    if let (Some(pos), Some(duration)) = (row["pos"].as_f64(), row["pdur"].as_f64()) {
        value["progress"] = json!({
            "pos": pos, "duration": duration, "watched": row["watched"].as_i64() == Some(1),
            "resumable": pos >= 10.0 && !is_watched(pos, duration),
        });
    }
    value["presentation"] = title_presentation(&value);
    value
}

fn item_rows(
    db: &Connection,
    profile: i64,
    rest: &str,
    args: impl Params,
) -> ApiResult<Vec<Value>> {
    let select = items_sql(profile);
    let visible = visibility(db, profile)?;
    Ok(rows(
        db,
        &format!("{select} WHERE m.missing = 0 AND {visible} {rest}"),
        args,
    )?)
}

pub fn items(
    db: &Connection,
    profile: i64,
    rest: &str,
    args: impl Params,
) -> ApiResult<Vec<Value>> {
    Ok(item_rows(db, profile, rest, args)?
        .iter()
        .map(item)
        .collect())
}

fn is_watched(pos: f64, duration: f64) -> bool {
    duration > 0.0 && pos / duration >= 0.9
}

fn visible_media_duration(db: &Connection, profile: i64, id: i64) -> ApiResult<f64> {
    let visible = visible_content(db, profile)?;
    db.query_row(
        &format!("SELECT coalesce(m.duration, 1) FROM media m WHERE m.id = ? AND {visible}"),
        [id],
        |row| row.get(0),
    )
    .optional()?
    .ok_or_else(ApiError::missing)
}

fn exists(db: &Connection, id: i64) -> ApiResult<()> {
    let present: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM media WHERE id = ?)",
        [id],
        |r| r.get(0),
    )?;
    if present {
        Ok(())
    } else {
        Err(ApiError::missing())
    }
}

fn save_progress(
    db: &Connection,
    pid: i64,
    id: i64,
    pos: f64,
    duration: f64,
    watched: bool,
) -> ApiResult {
    db.execute(
        "INSERT INTO progress (profile_id, media_id, pos, duration, watched, updated) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(profile_id, media_id) DO UPDATE SET pos = excluded.pos, duration = excluded.duration,
         watched = excluded.watched, updated = excluded.updated",
        params![pid, id, pos, duration, watched, now_ms()],
    )?;
    Ok(ok())
}

pub fn clean_progress(body: &Value) -> ApiResult<(f64, f64)> {
    let numeric = |key: &str| {
        let v = body.get(key)?;
        match v {
            Value::Null | Value::Bool(false) => Some(0.0),
            Value::Bool(true) => Some(1.0),
            Value::String(s) if s.trim().is_empty() => Some(0.0),
            _ => v.as_f64().or_else(|| v.as_str()?.trim().parse().ok()),
        }
        .filter(|v: &f64| v.is_finite())
    };
    let pos = numeric("pos").filter(|v| *v >= 0.0);
    let duration = numeric("duration").filter(|v| *v > 0.0 && *v <= 48.0 * 3600.0);
    let (Some(pos), Some(duration)) = (pos, duration) else {
        return Err(ApiError::bad("expected {pos, duration} in seconds"));
    };
    Ok((pos.min(duration), duration))
}

async fn progress(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let (pos, duration) = clean_progress(&body.map_or(Value::Null, |Json(body)| body))?;
    with_db(state, move |db, state| {
        visible_media_duration(db, p.profile, id)?;
        let mut result =
            save_progress(db, p.profile, id, pos, duration, is_watched(pos, duration))?;
        state.playback.beat(p, id);
        let video: bool = db.query_row(
            "SELECT kind = 'video' FROM media WHERE id = ?",
            [id],
            |row| row.get(0),
        )?;
        if video {
            crate::screen_time::note(db, state, p.profile)?;
        }
        // The player pauses and shows the reason.
        if let Some(reason) = crate::screen_time::blocked(db, p.profile, video)? {
            result["stop"] = json!(reason);
        }
        Ok(result)
    })
    .await
}

async fn watched(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let watched = body.is_none_or(|Json(body)| body["watched"] != false);
    with_db(state, move |db, _| {
        let duration = visible_media_duration(db, p.profile, id)?;
        if !watched {
            db.execute(
                "DELETE FROM progress WHERE profile_id = ? AND media_id = ?",
                params![p.profile, id],
            )?;
            return Ok(ok());
        }
        save_progress(db, p.profile, id, duration, duration, true)
    })
    .await
}

async fn history(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, _| {
        Ok(Json(json!(items(
            db,
            p.profile,
            "AND p.media_id IS NOT NULL ORDER BY p.updated DESC LIMIT 100",
            []
        )?)))
    })
    .await
}

async fn clear_history(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
) -> ApiResult {
    with_db(state, move |db, _| {
        Ok(Json(json!({
            "removed": db.execute("DELETE FROM progress WHERE profile_id = ?", [p.profile])?
        })))
    })
    .await
}

async fn remove_history(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    with_db(state, move |db, _| Ok(Json(json!({
        "removed": db.execute("DELETE FROM progress WHERE profile_id = ? AND media_id = ?", params![p.profile, id])?
    })))).await
}

fn continue_watching(db: &Connection, pid: i64) -> ApiResult<Vec<Value>> {
    let progress = item_rows(
        db,
        pid,
        "AND p.watched = 0 AND p.pos >= 10 ORDER BY p.updated DESC LIMIT 20",
        [],
    )?;
    let mut done: HashSet<String> = progress
        .iter()
        .filter_map(|row| row["show_key"].as_str().map(str::to_owned))
        .collect();
    let mut output: Vec<_> = progress
        .iter()
        .map(|row| (row["pupdated"].as_i64().unwrap_or(0), item(row)))
        .collect();
    let finished = item_rows(
        db,
        pid,
        "AND m.season IS NOT NULL AND p.watched = 1 ORDER BY p.updated DESC",
        [],
    )?;
    for row in &finished {
        let (Some(key), Some(season), Some(episode)) = (
            row["show_key"].as_str(),
            row["season"].as_i64(),
            row["episode"].as_i64(),
        ) else {
            continue;
        };
        if !done.insert(key.into()) {
            continue;
        }
        let next = item_rows(db, pid, "AND m.show_key = ? AND m.season IS NOT NULL AND
            (m.season > ? OR (m.season = ? AND m.episode > ?)) AND (p.watched IS NULL OR p.watched = 0)
            ORDER BY m.season, m.episode LIMIT 1", params![key, season, season, episode])?;
        if let Some(next) = next
            .first()
            .filter(|row| row["pos"].as_f64().unwrap_or(0.0) < 10.0)
        {
            let mut next = item(next);
            next["nextUp"] = json!(true);
            next["presentation"] = title_presentation(&next);
            output.push((row["pupdated"].as_i64().unwrap_or(0), next));
        }
    }
    output.sort_by_key(|(time, _)| std::cmp::Reverse(*time));
    Ok(output.into_iter().take(20).map(|(_, item)| item).collect())
}

async fn resume(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, _| {
        Ok(Json(json!(continue_watching(db, p.profile)?)))
    })
    .await
}

async fn watchlist(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, _| {
        Ok(Json(json!(items(
            db,
            p.profile,
            "AND w.media_id IS NOT NULL ORDER BY w.added DESC",
            []
        )?)))
    })
    .await
}

async fn add_watch(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    with_db(state, move |db, _| {
        visible_media_duration(db, p.profile, id)?;
        db.execute(
            "INSERT OR IGNORE INTO watchlist (profile_id, media_id, added) VALUES (?, ?, ?)",
            params![p.profile, id, now_ms()],
        )?;
        Ok(ok())
    })
    .await
}

async fn remove_watch(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    with_db(state, move |db, _| {
        visible_media_duration(db, p.profile, id)?;
        db.execute(
            "DELETE FROM watchlist WHERE profile_id = ? AND media_id = ?",
            params![p.profile, id],
        )?;
        Ok(ok())
    })
    .await
}

async fn markers(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    with_db(state, move |db, _| {
        playback_row(db, id, p.profile)?;
        Ok(Json(json!(marker_rows(db, id)?)))
    })
    .await
}

fn marker_rows(db: &Connection, id: i64) -> rusqlite::Result<Vec<Value>> {
    rows(
        db,
        "SELECT kind, start, end FROM markers WHERE media_id = ? ORDER BY start",
        [id],
    )
}

async fn update_markers(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let list = body
        .and_then(|Json(body)| {
            body.as_array()?
                .iter()
                .map(|row| {
                    let kind = row["kind"].as_str()?;
                    let start = row["start"].as_f64()?;
                    let end = row["end"].as_f64()?;
                    (matches!(kind, "intro" | "credits") && start >= 0.0 && end > start)
                        .then_some((kind.to_owned(), start, end))
                })
                .collect::<Option<Vec<_>>>()
        })
        .ok_or_else(|| {
            ApiError::bad("expected [{kind: intro|credits, start, end}] with end > start")
        })?;
    with_db(state, move |db, _| {
        let tx = db.transaction()?;
        exists(&tx, id)?;
        tx.execute("DELETE FROM markers WHERE media_id = ?", [id])?;
        for (kind, start, end) in list {
            tx.execute(
                "INSERT OR REPLACE INTO markers (media_id, kind, start, end) VALUES (?, ?, ?, ?)",
                params![id, kind, start, end],
            )?;
        }
        tx.commit()?;
        Ok(ok())
    })
    .await
}

async fn categories(State(state): State<Shared>) -> ApiResult {
    with_db(state, |db, _| Ok(Json(json!(rows(db,
        "SELECT c.id, c.name, c.type, (SELECT count(*) FROM libraries l WHERE l.category_id = c.id) AS used
         FROM categories c ORDER BY c.id", [])?)))).await
}

async fn libraries(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    with_db(state, |db, _| Ok(Json(json!(rows(db,
        "SELECT id, name, path, category_id AS categoryId, owner_profile AS ownerProfile FROM libraries ORDER BY id", [])?)))).await
}

async fn movies(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(filter): Query<HashMap<String, String>>,
) -> ApiResult {
    with_db(state, move |db, _| {
        let cat = category_term(&filter);
        let duplicate_visibility = visibility(db, p.profile)?.replace("m.", "m2.");
        let mut clause = format!("AND m.kind = 'video' AND m.season IS NULL {cat} AND m.id = (
            SELECT min(m2.id) FROM media m2 WHERE m2.title = m.title AND coalesce(m2.year,0) = coalesce(m.year,0)
            AND m2.kind = 'video' AND m2.season IS NULL AND m2.missing = 0 AND {duplicate_visibility})");
        let mut args = Vec::<SqlValue>::new();
        let field = |key: &str| filter.get(key).map(String::as_str).filter(|s| !s.is_empty());
        let numeric = |key| field(key).and_then(|s| s.parse::<f64>().ok()).filter(|n| n.is_finite());
        if field("language") == Some("mine") {
            let langs = crate::profile_preferences::profile_languages(db, p.profile);
            if !langs.is_empty() {
                let bind = vec!["?"; langs.len()].join(",");
                clause.push_str(&format!(" AND (m.language IS NULL OR m.language IN ({bind}))"));
                args.extend(langs.into_iter().map(SqlValue::Text));
            }
        }
        for (key, predicate) in [
            ("genre", " AND m.genres LIKE ?"), ("language", " AND m.language = ?"),
            ("certification", " AND m.certification = ?"), ("studio", " AND m.meta LIKE ?"),
        ] {
            let Some(value) = field(key) else { continue };
            let value = match key {
                "language" if value == "mine" => continue,
                "genre" | "studio" if value.contains(['"', '\\', '%', '_']) => continue,
                "genre" => format!("%\"{value}\"%"),
                "studio" => format!("%\"name\":\"{value}\"%"),
                _ => value.into(),
            };
            clause.push_str(predicate);
            args.push(SqlValue::Text(value));
        }
        if let Some(decade) = numeric("decade").filter(|n| *n != 0.0) {
            clause.push_str(" AND m.year BETWEEN ? AND ?");
            args.extend([SqlValue::Real(decade), SqlValue::Real(decade + 9.0)]);
        }
        if let Some(minimum) = numeric("minRating").filter(|n| *n != 0.0) {
            clause.push_str(" AND m.rating >= ?");
            args.push(SqlValue::Real(minimum));
        }
        let bands: Vec<_> = field("resolution").unwrap_or("").split(',').filter_map(|band| match band {
            "2160p" => Some("(m.width >= 3000 OR m.height >= 2000)"),
            "1080p" => Some("((m.width >= 1800 OR m.height >= 1000) AND NOT (m.width >= 3000 OR m.height >= 2000))"),
            "720p" => Some("((m.width >= 1200 OR m.height >= 700) AND NOT (m.width >= 1800 OR m.height >= 1000))"),
            _ => None,
        }).collect();
        if !bands.is_empty() {
            clause.push_str(&format!(" AND ({})", bands.join(" OR ")));
        }
        clause.push_str(match field("watched") {
            Some("watched") => " AND p.watched = 1",
            Some("unwatched") => " AND coalesce(p.watched,0) = 0",
            _ => "",
        });
        clause.push_str(" ORDER BY ");
        clause.push_str(match field("sort") {
            Some("popular") => "m.votes DESC, m.show_key",
            Some("quality") => "(coalesce(m.width,0) * coalesce(m.height,0)) DESC, m.size DESC",
            Some("newest") => "m.year DESC, m.show_key",
            Some("oldest") => "m.year ASC, m.show_key",
            Some("shuffle") => {
                args.push(SqlValue::Integer(numeric("seed").unwrap_or(0.0) as i64));
                "((m.id * 2654435761 + ?) % 1000003)"
            }
            _ => "m.show_key",
        });
        let result = item_rows(db, p.profile, &clause, params_from_iter(args))?;
        let mut items = Vec::new();
        let mut buckets = BTreeMap::<String, Vec<Value>>::new();
        let group = field("group").filter(|group| matches!(*group, "genre" | "collection" | "decade" | "rating"));
        for row in &result {
            let item = item(row);
            if let Some(group) = group {
                let name = match group {
                    "genre" => item["genres"][0].as_str().unwrap_or("Other").to_owned(),
                    "collection" => decode(&row["meta"], Value::Null)["collection"].as_str().unwrap_or("Other").to_owned(),
                    "decade" => item["year"].as_i64().filter(|year| *year != 0)
                        .map_or_else(|| "Unknown".into(), |year| format!("{}s", year.div_euclid(10) * 10)),
                    _ => item["certification"].as_str().unwrap_or("Unrated").to_owned(),
                };
                buckets.entry(name).or_default().push(item.clone());
            }
            items.push(item);
        }
        let mut response = json!({"items": items});
        if let Some(group) = group {
            let mut groups: Vec<_> = buckets.into_iter().map(|(name, items)| json!({ "name": name, "items": items })).collect();
            if group == "decade" { groups.reverse(); }
            response["groups"] = json!(groups);
        }
        Ok(Json(response))
    })
    .await
}

async fn movie_facets(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
) -> ApiResult {
    with_db(state, move |db, _| {
        let visible = visibility(db, p.profile)?;
        let movies = rows(db, &format!("SELECT genres, year, language, certification, width, height, meta
            FROM media m WHERE m.missing = 0 AND {visible} AND m.kind = 'video' AND m.season IS NULL"), [])?;
        let mut genres = BTreeSet::new();
        let mut decades = BTreeSet::new();
        let mut languages = BTreeSet::new();
        let mut certs = BTreeSet::new();
        let mut resolutions = HashSet::new();
        let mut studios = BTreeMap::new();
        for row in &movies {
            for genre in decode(&row["genres"], json!([])).as_array().into_iter().flatten().filter_map(Value::as_str) {
                genres.insert(genre.to_owned());
            }
            if let Some(year) = row["year"].as_i64().filter(|year| *year != 0) { decades.insert(year.div_euclid(10) * 10); }
            if let Some(lang) = row["language"].as_str().filter(|lang| !lang.is_empty()) { languages.insert(lang); }
            if let Some(cert) = row["certification"].as_str().filter(|cert| !cert.is_empty()) { certs.insert(cert); }
            if let Some(resolution) = resolution(row) { resolutions.insert(resolution); }
            let meta = decode(&row["meta"], Value::Null);
            for studio in meta["studios"].as_array().into_iter().flatten() {
                if let Some(name) = studio["name"].as_str() {
                    studios.entry(name.to_owned()).or_insert_with(|| studio.clone());
                }
            }
        }
        let resolutions: Vec<_> = ["2160p", "1080p", "720p"].into_iter().filter(|r| resolutions.contains(r)).collect();
        Ok(Json(json!({
            "genres": genres, "decades": decades.into_iter().rev().collect::<Vec<_>>(), "languages": languages,
            "certifications": certs, "resolutions": resolutions,
            "studios": studios.into_values().collect::<Vec<_>>(),
        })))
    }).await
}

pub fn title_similarity(a: &str, b: &str) -> f64 {
    let a_words: HashSet<_> = a.split_whitespace().collect();
    let b_words: HashSet<_> = b.split_whitespace().collect();
    let dice = if a_words.is_empty() || b_words.is_empty() {
        0.0
    } else {
        (2 * a_words.intersection(&b_words).count()) as f64 / (a_words.len() + b_words.len()) as f64
    };
    if a == b {
        return 1.0;
    }
    let a: Vec<_> = a.encode_utf16().collect();
    let b: Vec<_> = b.encode_utf16().collect();
    let window = (a.len().max(b.len()) / 2).saturating_sub(1);
    let mut matched = vec![false; b.len()];
    let mut ordered = Vec::new();
    for (i, ch) in a.iter().enumerate() {
        if let Some(j) = (i.saturating_sub(window)..(i + window + 1).min(b.len()))
            .find(|j| !matched[*j] && b[*j] == *ch)
        {
            matched[j] = true;
            ordered.push(ch);
        }
    }
    if ordered.is_empty() {
        return dice;
    }
    let m = ordered.len() as f64;
    let transpositions = ordered
        .into_iter()
        .zip(
            b.iter()
                .zip(matched)
                .filter(|(_, found)| *found)
                .map(|(ch, _)| ch),
        )
        .filter(|(a, b)| a != b)
        .count() as f64
        / 2.0;
    let jaro = (m / a.len() as f64 + m / b.len() as f64 + (m - transpositions) / m) / 3.0;
    let prefix = a.iter().zip(&b).take(4).take_while(|(a, b)| a == b).count() as f64;
    dice.max(jaro + prefix * 0.1 * (1.0 - jaro))
}

async fn search(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let key = crate::scanner::normalize_title(query.get("q").map_or("", String::as_str));
    with_db(state, move |db, _| {
        if key.is_empty() {
            return Ok(Json(json!({"items": [], "shows": []})));
        }
        let mut found = if key.encode_utf16().count() >= 3 {
            rows(
                db,
                "SELECT m.id FROM media_fts f JOIN media m ON m.id = f.rowid
                WHERE f.key MATCH ? AND m.missing = 0 AND m.lib_type IS NULL LIMIT 100",
                [format!("\"{key}\"")],
            )?
        } else {
            Vec::new()
        };
        if found.is_empty() {
            let mut fuzzy: Vec<_> = rows(
                db,
                "SELECT id, show_key FROM media WHERE missing = 0 AND lib_type IS NULL",
                [],
            )?
            .into_iter()
            .map(|row| {
                (
                    title_similarity(&key, row["show_key"].as_str().unwrap_or("")),
                    row,
                )
            })
            .filter(|(score, _)| *score >= 0.85)
            .collect();
            fuzzy.sort_by(|a, b| b.0.total_cmp(&a.0));
            found = fuzzy.into_iter().take(50).map(|(_, row)| row).collect();
        }
        let ids: Vec<_> = found.iter().filter_map(|row| row["id"].as_i64()).collect();
        if ids.is_empty() {
            return Ok(Json(json!({"items": [], "shows": []})));
        }
        let placeholders = vec!["?"; ids.len()].join(",");
        let result = item_rows(
            db,
            p.profile,
            &format!("AND m.id IN ({placeholders})"),
            params_from_iter(&ids),
        )?;
        let by_id: HashMap<_, _> = result
            .iter()
            .filter_map(|row| Some((row["id"].as_i64()?, row)))
            .collect();
        let mut keys = HashSet::new();
        let mut hits = Vec::new();
        for id in ids {
            if let Some(row) = by_id.get(&id) {
                if !row["season"].is_null() && row["kind"] != "audio" {
                    keys.insert(row["show_key"].as_str().unwrap_or(""));
                } else {
                    hits.push(item(row));
                }
            }
        }
        let shows: Vec<_> = show_cards(db, p.profile, "")?
            .into_iter()
            .filter(|row| keys.contains(row["key"].as_str().unwrap_or("")))
            .collect();
        Ok(Json(json!({ "items": hits, "shows": shows })))
    })
    .await
}

pub fn show_cards(db: &Connection, profile: i64, category: &str) -> ApiResult<Vec<Value>> {
    let visible = visibility(db, profile)?;
    let mut shows = rows(db, &format!(
        "SELECT m.show_key AS key, min(m.title) AS title, max(m.poster) AS poster, max(m.backdrop) AS backdrop,
         max(m.year) AS year, count(*) AS episodes, count(DISTINCT m.season) AS seasons,
         sum(CASE WHEN p.watched = 1 THEN 1 ELSE 0 END) AS watched, max(m.added_at) AS added, max(m.rating) AS rating,
         max(m.genres) AS genres, max(CASE WHEN m.tmdb_id > 0 THEN m.tmdb_id END) AS tmdbId FROM media m LEFT JOIN progress p ON p.media_id = m.id AND p.profile_id = ?
         WHERE m.missing = 0 AND {visible} {category} AND m.season IS NOT NULL GROUP BY m.show_key ORDER BY m.show_key"
    ), [profile])?;
    for show in &mut shows {
        show["genres"] = decode(&show["genres"], json!([]));
        if show["tmdbId"].is_null() {
            show.as_object_mut().unwrap().remove("tmdbId");
        }
    }
    Ok(shows)
}

async fn shows(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(filter): Query<HashMap<String, String>>,
) -> ApiResult {
    with_db(state, move |db, _| {
        Ok(Json(json!(show_cards(
            db,
            p.profile,
            &category_term(&filter)
        )?)))
    })
    .await
}

async fn show(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(key): Path<String>,
) -> ApiResult {
    with_db(state, move |db, _| {
        let eps = item_rows(db, p.profile, "AND m.show_key = ? AND m.season IS NOT NULL ORDER BY m.season, m.episode", [&key])?;
        let first = eps.iter().find(|row| !row["meta"].is_null()).or(eps.first()).ok_or_else(ApiError::missing)?;
        let mut seasons = Vec::new();
        for group in eps.chunk_by(|a, b| a["season"] == b["season"]) {
            seasons.push(json!({ "season": group[0]["season"], "episodes": group.iter().map(item).collect::<Vec<_>>() }));
        }
        let mut value = json!({
            "key": key, "title": first["title"], "poster": first["poster"], "backdrop": first["backdrop"],
            "overview": first["overview"], "genres": decode(&first["genres"], json!([])),
            "meta": decode(&first["meta"], Value::Null), "target": series_target(&seasons), "seasons": seasons,
        });
        if let Some(vote) = taste::votes(db, p.profile)?.get(&format!("s{key}")) {
            value["vote"] = json!(vote);
        }
        Ok(Json(value))
    }).await
}

async fn albums(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(filter): Query<HashMap<String, String>>,
) -> ApiResult {
    with_db(state, move |db, state| {
        let visible = visibility(db, p.profile)?;
        let category = category_term(&filter);
        let mut result = rows(db, &format!(
            "SELECT coalesce(album, 'Unknown album') AS album, coalesce(artist, 'Unknown artist') AS artist,
             count(*) AS tracks, max(year) AS year, coalesce(sum(duration), 0) AS duration, min(id) AS firstId,
             coalesce(artist, 'Unknown artist') || char(1) || coalesce(album, 'Unknown album') AS key
             FROM media m WHERE m.missing = 0 AND {visible} {category} AND m.kind = 'audio' GROUP BY 1, 2 ORDER BY 2, 1"
        ), [])?;
        for album in &mut result {
            if let Some(id) = album["firstId"].as_i64() {
                album["art"] = json!(signed_url(&state.auth, p, &format!("/api/art/{id}"), id, 7 * 86400));
            }
        }
        Ok(Json(json!(result)))
    }).await
}

async fn album(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(key): Path<String>,
) -> ApiResult {
    with_db(state, move |db, state| {
        let mut parts = key.split(char::from(1));
        let artist = parts.next().unwrap_or("");
        let album = parts.next().unwrap_or("");
        let mut tracks = items(
            db,
            p.profile,
            "AND m.kind = 'audio' AND coalesce(m.artist, 'Unknown artist') = ?
            AND coalesce(m.album, 'Unknown album') = ? ORDER BY m.track, m.title, m.id",
            [artist, album],
        )?;
        for track in &mut tracks {
            if let Some(id) = track["id"].as_i64() {
                track["art"] = json!(signed_url(
                    &state.auth,
                    p,
                    &format!("/api/art/{id}"),
                    id,
                    7 * 86400
                ));
            }
        }
        Ok(Json(json!(tracks)))
    })
    .await
}

async fn details(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    with_db(state, move |db, _| {
        let select = items_sql(p.profile);
        let visible = visibility(db, p.profile)?;
        let row = rows(db, &format!("{select} WHERE m.id = ? AND {visible}"), [id])?.pop().ok_or_else(ApiError::missing)?;
        let mut value = item(&row);
        let streams = decode(&row["streams"], json!({ "audio": [], "subs": [] }));
        let versions = if value["type"] == "movie" {
            item_rows(db, p.profile, "AND m.title = ? AND coalesce(m.year, 0) = ? AND m.kind = 'video'
                AND m.season IS NULL ORDER BY m.id", params![row["title"].as_str(), row["year"].as_i64().unwrap_or(0)])?
                .iter().map(|row| json!({ "id": row["id"], "resolution": resolution(row), "size": row["size"] })).collect::<Vec<_>>()
        } else { Vec::new() };
        let mut metadata = json!({
            "file": { "path": if library_only(p).is_ok() { row["path"].clone() } else { Value::Null }, "size": row["size"], "container": row["container"], "vcodec": row["vcodec"],
                "acodec": row["acodec"], "width": row["width"], "height": row["height"], "addedAt": row["added_at"] },
            "tmdbId": row["tmdb_id"].as_i64().filter(|id| *id != 0), "tagline": row["tagline"], "votes": row["votes"],
            "meta": decode(&row["meta"], Value::Null), "audio": streams["audio"], "subtitles": streams["subs"],
            "markers": marker_rows(db, id)?, "similar": similar_items(db, p.profile, &row)?,
            "versions": if versions.len() > 1 { versions } else { Vec::new() },
        });
        if let Some(vote) = taste::votes(db, p.profile)?.get(&taste::key(&row)) {
            value["vote"] = json!(vote);
        }
        if let Some(tracks) = metadata["subtitles"].as_array_mut() {
            tracks.extend(crate::captions::tracks(db, id)?);
        }
        value.as_object_mut().unwrap().extend(metadata.as_object().unwrap().clone());
        Ok(Json(value))
    }).await
}

/// What the suggestions compare. Loading whole rows here made every title page read the full library.
struct Candidate {
    id: i64,
    title: String,
    episode: bool,
    genres: Vec<String>,
    collection: Option<String>,
    year: Option<i64>,
    language: Option<String>,
    key: String,
    watched: bool,
}

fn candidates(db: &Connection, profile: i64) -> ApiResult<Vec<Candidate>> {
    let visible = visibility(db, profile)?;
    let found = rows(
        db,
        &format!(
            "SELECT m.id, m.title, m.season, m.show_key, m.genres, m.year, m.language, coalesce(p.watched, 0) AS watched,
             CASE WHEN json_valid(m.meta) THEN json_extract(m.meta, '$.collection') END AS part_of
             FROM media m LEFT JOIN progress p ON p.media_id = m.id AND p.profile_id = {profile}
             WHERE m.missing = 0 AND {visible} AND m.kind = 'video'"
        ),
        [],
    )?;
    let text = |value: &Value| {
        value
            .as_str()
            .filter(|text| !text.is_empty())
            .map(String::from)
    };
    Ok(found
        .iter()
        .map(|row| Candidate {
            id: row["id"].as_i64().unwrap_or(0),
            title: row["title"].as_str().unwrap_or("").into(),
            episode: !row["season"].is_null(),
            genres: serde_json::from_value(decode(&row["genres"], json!([]))).unwrap_or_default(),
            collection: text(&row["part_of"]),
            year: row["year"].as_i64().filter(|year| *year != 0),
            language: text(&row["language"]),
            key: taste::key(row),
            watched: row["watched"] == 1,
        })
        .collect())
}

fn ranked_similar<'a>(
    seed: &Candidate,
    pool: impl Iterator<Item = &'a Candidate>,
    limit: usize,
) -> Vec<&'a Candidate> {
    let mut ranked: Vec<_> = pool
        .filter(|candidate| seed.id != candidate.id && seed.episode == candidate.episode)
        .filter_map(|candidate| {
            let shared = |genre: &&String| seed.genres.contains(genre);
            let mut score = candidate.genres.iter().filter(shared).count() * 4;
            if seed.collection.is_some() && seed.collection == candidate.collection {
                score += 10;
            }
            if let (Some(a), Some(b)) = (seed.year, candidate.year)
                && a.abs_diff(b) <= 5
            {
                score += 2;
            }
            if seed.language.is_some() && seed.language == candidate.language {
                score += 1;
            }
            (score >= 4).then_some((score, candidate))
        })
        .collect();
    ranked.sort_by_key(|(score, candidate)| (std::cmp::Reverse(*score), candidate.id));
    ranked
        .into_iter()
        .take(limit)
        .map(|(_, candidate)| candidate)
        .collect()
}

/// Full items for the chosen ids, in that order.
fn chosen_items(db: &Connection, profile: i64, ids: &[i64]) -> ApiResult<Vec<Value>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let list = ids.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
    let mut found = items(db, profile, &format!("AND m.id IN ({list})"), [])?;
    found.sort_by_key(|item| ids.iter().position(|id| item["id"] == *id));
    Ok(found)
}

fn similar_items(db: &Connection, profile: i64, seed: &Value) -> ApiResult<Vec<Value>> {
    if seed["kind"] != "video" {
        return Ok(Vec::new());
    }
    let votes = taste::votes(db, profile)?;
    let pool = candidates(db, profile)?;
    let Some(seed) = pool.iter().find(|candidate| seed["id"] == candidate.id) else {
        return Ok(Vec::new());
    };
    let liked = |candidate: &&Candidate| votes.get(&candidate.key) != Some(&-1);
    let mut titles = HashSet::from([seed.title.as_str()]);
    let ids: Vec<_> = ranked_similar(seed, pool.iter().filter(liked), 60)
        .into_iter()
        .filter(|candidate| seed.episode || titles.insert(&candidate.title))
        .take(12)
        .map(|candidate| candidate.id)
        .collect();
    chosen_items(db, profile, &ids)
}

fn because_you_watched(db: &Connection, profile: i64) -> ApiResult<Vec<Value>> {
    let visible = visibility(db, profile)?;
    let recent = rows(
        db,
        &format!(
            "SELECT m.id FROM media m JOIN progress p ON p.media_id = m.id AND p.profile_id = {profile}
             WHERE m.missing = 0 AND {visible} AND m.kind = 'video' AND p.watched = 1 ORDER BY p.updated DESC LIMIT 40"
        ),
        [],
    )?;
    if recent.is_empty() {
        return Ok(Vec::new());
    }
    let votes = taste::votes(db, profile)?;
    let vote = |candidate: &Candidate| votes.get(&candidate.key).copied().unwrap_or(0);
    let pool = candidates(db, profile)?;
    let mut seeds: Vec<_> = recent
        .iter()
        .filter_map(|row| pool.iter().find(|candidate| row["id"] == candidate.id))
        .filter(|seed| vote(seed) >= 0)
        .collect();
    // Titles with a thumbs up lead. The rest keep the order in which they were watched.
    seeds.sort_by_key(|seed| std::cmp::Reverse(vote(seed)));
    let mut used = HashSet::new();
    let mut shown = HashSet::new();
    let mut recommendations = Vec::new();
    for seed in seeds {
        if !used.insert(seed.title.as_str()) {
            continue;
        }
        let mut episodes = HashSet::new();
        let open = pool
            .iter()
            .filter(|candidate| !candidate.watched && vote(candidate) >= 0);
        let chosen: Vec<_> = ranked_similar(seed, open, 40)
            .into_iter()
            .filter(|candidate| {
                !shown.contains(&candidate.id)
                    && candidate.title != seed.title
                    && (!candidate.episode || episodes.insert(candidate.title.as_str()))
            })
            .take(12)
            .map(|candidate| candidate.id)
            .collect();
        if chosen.len() < 3 {
            continue;
        }
        shown.extend(chosen.iter().copied());
        recommendations
            .push(json!({ "because": seed.title, "items": chosen_items(db, profile, &chosen)? }));
        if recommendations.len() == 2 {
            break;
        }
    }
    Ok(recommendations)
}

async fn next(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    with_db(state, move |db, _| {
        playback_row(db, id, p.profile)?;
        items(db, p.profile, "AND m.id = (SELECT n.id FROM media n JOIN media current ON current.id = ?
            WHERE n.missing = 0 AND n.season IS NOT NULL AND n.episode IS NOT NULL AND
            current.season IS NOT NULL AND current.episode IS NOT NULL AND n.show_key = current.show_key AND
            (n.season > current.season OR (n.season = current.season AND n.episode > current.episode))
            ORDER BY n.season, n.episode LIMIT 1)", [id])?.pop().map(Json).ok_or_else(ApiError::missing)
    }).await
}

static HOME_LAYOUT: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("../../web/shared/home.json")).expect("valid home layout")
});

async fn home(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, state| {
        let visible = visibility(db, p.profile)?;
        let mut stats = rows(db, &format!(
            "SELECT count(*) items, coalesce(sum(m.duration),0) durationSec, coalesce(sum(m.size),0) bytes,
             count(CASE WHEN m.kind = 'video' AND m.season IS NULL THEN 1 END) movies,
             count(DISTINCT CASE WHEN m.season IS NOT NULL THEN show_key END) shows,
             count(CASE WHEN m.kind = 'audio' THEN 1 END) music,
             count(CASE WHEN p.watched = 0 AND p.pos >= 10 THEN 1 END) inProgress,
             (SELECT count(*) FROM media WHERE missing = 1) missing
             FROM media m LEFT JOIN progress p ON p.media_id = m.id AND p.profile_id = ?
             WHERE m.missing = 0 AND {visible}"
        ), [p.profile])?.pop().ok_or_else(ApiError::missing)?;
        if library_only(p).is_ok() {
            stats["source"] = json!(state.media_root);
        }
        if let Some((total, free)) = crate::admin::disk(std::path::Path::new(&state.media_root)) {
            stats["disk"] = json!({ "free": free, "total": total });
        }
        let mut seen = HashSet::new();
        let recently_added: Vec<_> = items(db, p.profile,
            "AND m.kind = 'video' ORDER BY m.added_at DESC, m.id DESC LIMIT 60", [])?.into_iter()
            .filter(|item| item["type"] != "episode" || seen.insert(item["title"].as_str().unwrap_or("").to_lowercase()))
            .take(20).collect();
        let mut shows = show_cards(db, p.profile, "")?;
        shows.truncate(20);
        let continuing = continue_watching(db, p.profile)?;
        let movies = items(db, p.profile, "AND m.kind = 'video' AND m.season IS NULL ORDER BY m.added_at DESC LIMIT 20", [])?;
        let spotlight = spotlight_id(&recently_added, &movies, &continuing);
        let mut home = json!({
            "layout": &*HOME_LAYOUT, "stats": stats, "continueWatching": continuing, "because": because_you_watched(db, p.profile)?,
            "recentlyAdded": recently_added, "shows": shows,
            "movies": movies,
            "history": items(db, p.profile, "AND p.media_id IS NOT NULL ORDER BY p.updated DESC LIMIT 20", [])?,
            "continueExtras": crate::books::continue_extras(db, p.profile)?,
        });
        let new_episodes = crate::upcoming::new_episodes(db, p.profile, 0)?;
        if !new_episodes.is_empty() {
            home["newEpisodes"] = json!(new_episodes);
        }
        // Omit the key when nothing qualifies, so a library with no titles matches the reference shape.
        if let Some(id) = spotlight { home["spotlightId"] = json!(id); }
        Ok(Json(home))
    }).await
}

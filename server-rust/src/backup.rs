use std::collections::HashMap;

use axum::{
    Extension, Json,
    extract::{DefaultBodyLimit, State},
    http::Method,
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use crate::{
    account::admin_only,
    auth::Principal,
    db::{rows, set_setting},
    http::{Access, Api, ApiError, ApiResult, Shared, with_db},
};

pub fn routes(api: &mut Api) {
    api.route("/backup", Method::GET, Access::Adults, get(export));
    api.route(
        "/backup",
        Method::POST,
        Access::Adults,
        post(restore).layer(DefaultBodyLimit::max(64 << 20)),
    );
}

const TABLES: &[(&str, &str)] = &[
    (
        "settings",
        "SELECT k,v FROM settings WHERE substr(k,1,5)='pref_'",
    ),
    (
        "progress",
        "SELECT m.path,p.pos,p.duration,p.watched,p.updated FROM progress p JOIN media m ON m.id=p.media_id WHERE p.profile_id=1",
    ),
    (
        "watchlist",
        "SELECT m.path,w.added FROM watchlist w JOIN media m ON m.id=w.media_id WHERE w.profile_id=1",
    ),
    (
        "markers",
        "SELECT m.path,k.kind,k.start,k.end FROM markers k JOIN media m ON m.id=k.media_id",
    ),
    ("matchOverrides", "SELECT k,tmdb_id FROM match_overrides"),
    (
        "bookProgress",
        "SELECT b.path,p.loc,p.pct,p.updated FROM book_progress p JOIN books b ON b.id=p.book_id WHERE p.profile_id=1",
    ),
    (
        "liveSources",
        "SELECT type,name,url,epg_url,content,enabled,max_conn FROM live_sources ORDER BY id",
    ),
    (
        "channels",
        "SELECT number,name,source,epoch,hidden FROM channels ORDER BY id",
    ),
    (
        "profiles",
        "SELECT name,kids,max_rating,libraries,created_at FROM profiles WHERE id<>1",
    ),
    (
        "devices",
        "SELECT d.name,d.token_hash,d.created_at,d.last_seen,p.name profile FROM devices d JOIN profiles p ON p.id=d.profile_id WHERE d.opened=0",
    ),
];

async fn export(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    with_db(state, |db, _| {
        let tx = db.transaction()?;
        let mut data = json!({ "version": 1, "exportedAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true) });
        for (name, sql) in TABLES {
            data[*name] = json!(rows(&tx, sql, [])?);
        }
        tx.commit()?;
        Ok(Json(data))
    }).await
}

fn number(value: &Value) -> Option<f64> {
    match value {
        Value::Null | Value::Bool(false) => Some(0.0),
        Value::Bool(true) => Some(1.0),
        Value::String(s) if s.trim().is_empty() => Some(0.0),
        _ => value
            .as_f64()
            .or_else(|| value.as_str()?.trim().parse().ok()),
    }
    .filter(|n| n.is_finite())
}

fn integer(value: &Value) -> i64 {
    number(value).unwrap_or(0.0) as i64
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(n) => n.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}

fn entry_id(db: &Connection, sql: &str, value: &Value) -> rusqlite::Result<Option<i64>> {
    if let Some(path) = value["path"].as_str() {
        db.query_row(sql, [path], |row| row.get(0)).optional()
    } else {
        Ok(None)
    }
}

fn entries<'a>(data: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    data[key].as_array().into_iter().flatten()
}

async fn restore(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(p)?;
    let data = body.map_or(Value::Null, |Json(data)| data);
    if data["version"] != 1 {
        return Err(ApiError::bad("not a backup file this version understands"));
    }
    for key in [
        "settings",
        "progress",
        "watchlist",
        "markers",
        "matchOverrides",
        "devices",
    ] {
        if !data[key]
            .as_array()
            .is_some_and(|rows| rows.iter().all(|row| row.is_object() || row.is_array()))
        {
            return Err(ApiError::bad(format!("bad {key}")));
        }
    }
    with_db(state, move |db, _| {
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut count: HashMap<_, _> = TABLES.iter().map(|(name,_)| (*name, 0_u64)).collect();
        count.insert("skipped", 0);
        let mut increment = |name| *count.get_mut(name).unwrap() += 1;
        for row in entries(&data,"settings") {
            if let (Some(key), Some(value)) = (row["k"].as_str().filter(|key| key.starts_with("pref_")), row["v"].as_str()) {
                set_setting(&tx, key, value)?;
                increment("settings");
            }
        }
        let media = "SELECT id FROM media WHERE path=?";
        for row in entries(&data,"progress") {
            let Some(id) = entry_id(&tx, media, row)? else { increment("skipped"); continue; };
            tx.execute("INSERT INTO progress (profile_id,media_id,pos,duration,watched,updated) VALUES (1,?,?,?,?,?)
                ON CONFLICT(profile_id,media_id) DO UPDATE SET pos=excluded.pos,duration=excluded.duration,watched=excluded.watched,updated=excluded.updated",
                params![id, number(&row["pos"]), number(&row["duration"]), truthy(&row["watched"]), integer(&row["updated"])])?;
            increment("progress");
        }
        for row in entries(&data,"watchlist") {
            let Some(id) = entry_id(&tx, media, row)? else { increment("skipped"); continue; };
            tx.execute("INSERT OR REPLACE INTO watchlist (profile_id,media_id,added) VALUES (1,?,?)", params![id,integer(&row["added"])])?;
            increment("watchlist");
        }
        for row in entries(&data,"markers") {
            let id = entry_id(&tx, media, row)?;
            let kind = row["kind"].as_str().filter(|kind| matches!(*kind, "intro" | "credits"));
            match (id, kind, number(&row["start"]), number(&row["end"])) {
                (Some(id), Some(kind), Some(start), Some(end)) if end > start => {
                    tx.execute("INSERT OR REPLACE INTO markers (media_id,kind,start,end) VALUES (?,?,?,?)", params![id,kind,start,end])?;
                    increment("markers");
                }
                _ => increment("skipped"),
            }
        }
        for row in entries(&data,"matchOverrides") {
            if let (Some(key),Some(id)) = (row["k"].as_str(), row["tmdb_id"].as_i64()) {
                tx.execute("INSERT OR REPLACE INTO match_overrides (k,tmdb_id) VALUES (?,?)", params![key,id])?;
                increment("matchOverrides");
            }
        }
        for row in entries(&data,"bookProgress") {
            let id = entry_id(&tx, "SELECT id FROM books WHERE path=?", row)?;
            if let (Some(id), Some(loc)) = (id, row["loc"].as_str()) {
                tx.execute("INSERT OR REPLACE INTO book_progress (profile_id,book_id,loc,pct,updated) VALUES (1,?,?,?,?)",
                    params![id,loc,number(&row["pct"]).unwrap_or(0.0),integer(&row["updated"])])?;
                increment("bookProgress");
            } else {
                increment("skipped");
            }
        }
        for row in entries(&data,"liveSources") {
            let (Some(kind),Some(url),Some(name)) = (row["type"].as_str(),row["url"].as_str(),row["name"].as_str()) else { continue };
            if !matches!(kind, "hdhomerun" | "xtream" | "m3u") { continue; }
            if tx.execute("INSERT INTO live_sources (type,name,url,epg_url,content,enabled,max_conn) SELECT ?1,?2,?3,?4,?5,?6,?7
                WHERE NOT EXISTS(SELECT 1 FROM live_sources WHERE type=?1 AND url=?3)",
                params![kind,name,url,row["epg_url"].as_str(),row["content"].as_str(),row["enabled"] != 0,
                    (!row["max_conn"].is_null()).then(|| integer(&row["max_conn"]))])? != 0 {
                increment("liveSources");
            }
        }
        for row in entries(&data,"channels") {
            if let (Some(name),Some(source)) = (row["name"].as_str(),row["source"].as_str()) {
                tx.execute("INSERT OR IGNORE INTO channels (number,name,source,epoch,hidden) VALUES (?,?,?,?,?)",
                    params![integer(&row["number"]),name,source,integer(&row["epoch"]),truthy(&row["hidden"])])?;
                increment("channels");
            }
        }
        let mut profiles = HashMap::from([("Admin", 1)]);
        for row in entries(&data,"profiles") {
            let Some(name) = row["name"].as_str().filter(|name| !profiles.contains_key(name)) else { continue };
            let existing: Option<i64> = tx.query_row("SELECT id FROM profiles WHERE name=?", [name], |row| row.get(0)).optional()?;
            let id = if let Some(id) = existing { id } else {
                increment("profiles");
                tx.prepare("INSERT INTO profiles (name,kids,max_rating,libraries,created_at) VALUES (?,?,?,?,?)")?
                    .insert(params![name,truthy(&row["kids"]),row["max_rating"].as_str(),row["libraries"].as_str(),integer(&row["created_at"])])?
            };
            profiles.insert(name,id);
        }
        for row in entries(&data,"devices") {
            if let (Some(name), Some(hash)) = (row["name"].as_str(), row["token_hash"].as_str()) {
                let profile = row["profile"].as_str().and_then(|name| profiles.get(name).copied()).unwrap_or(1);
                tx.execute("INSERT OR IGNORE INTO devices (name,token_hash,created_at,last_seen,profile_id) VALUES (?,?,?,?,?)",
                    params![name,hash,integer(&row["created_at"]),(!row["last_seen"].is_null()).then(|| integer(&row["last_seen"])),profile])?;
                increment("devices");
            }
        }
        tx.commit()?;
        Ok(Json(json!(count)))
    }).await
}

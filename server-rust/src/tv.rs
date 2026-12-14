use std::collections::{HashMap, HashSet};

use axum::{
    Extension, Json,
    extract::{Path, Query, State},
    http::Method,
    routing::{delete, get, post, put},
};
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use serde_json::{Value, json};

use crate::{
    account::library_only,
    auth::{Principal, now_ms},
    catalog::{items, visibility},
    db::{rows, set_setting, setting},
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
};

const EPOCH: i64 = 1_704_067_200_000;

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile};
    api.route("/tv/favs", Method::GET, Profile, get(favs));
    api.route("/tv/favs", Method::PUT, Profile, put(update_favs));
    api.route("/tv/guide", Method::GET, Profile, get(guide));
    api.route("/tv/now/{id}", Method::GET, Profile, get(now));
    api.route("/tv/channels", Method::GET, Profile, get(channels));
    api.route("/tv/channels", Method::POST, Adults, post(create_channel));
    api.route(
        "/tv/channels/generate",
        Method::POST,
        Adults,
        post(generate),
    );
    api.route(
        "/tv/channels/{id}",
        Method::PUT,
        Adults,
        put(update_channel),
    );
    api.route(
        "/tv/channels/{id}",
        Method::DELETE,
        Adults,
        delete(remove_channel),
    );
}

async fn favs(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, _| {
        let keys: Vec<String> = db
            .prepare("SELECT k FROM channel_favs WHERE profile_id=? ORDER BY k")?
            .query_map([p.profile], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        Ok(Json(json!(keys)))
    })
    .await
}

async fn update_favs(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let keys = body
        .as_array()
        .filter(|keys| keys.len() <= 1000)
        .and_then(|keys| {
            keys.iter()
                .map(|key| {
                    key.as_str().filter(|key| {
                        (2..=10).contains(&key.len())
                            && matches!(key.as_bytes()[0], b't' | b'l')
                            && key.as_bytes()[1..].iter().all(u8::is_ascii_digit)
                    })
                })
                .collect::<Option<Vec<_>>>()
        })
        .ok_or_else(|| ApiError::bad("expected a list of t<id>/l<id> keys"))?;
    let keys: Vec<_> = keys.into_iter().map(str::to_owned).collect();
    with_db(state, move |db, _| {
        let tx = db.transaction()?;
        tx.execute("DELETE FROM channel_favs WHERE profile_id=?", [p.profile])?;
        for key in keys {
            tx.execute(
                "INSERT OR IGNORE INTO channel_favs (profile_id,k) VALUES (?,?)",
                params![p.profile, key],
            )?;
        }
        tx.commit()?;
        Ok(ok())
    })
    .await
}

fn safe(value: &str) -> bool {
    !value.contains(['"', '%', '_'])
}

fn source(value: &Value) -> ApiResult<Value> {
    let error = || ApiError::bad("bad source");
    let kind = value["type"].as_str().ok_or_else(error)?;
    match kind {
        "movies" | "shows" => Ok(json!({ "type": kind })),
        "genre" | "show" => {
            let value = value["value"]
                .as_str()
                .filter(|value| {
                    !value.is_empty() && value.encode_utf16().count() < 120 && safe(value)
                })
                .ok_or_else(error)?;
            Ok(json!({ "type": kind, "value": value }))
        }
        _ => Err(error()),
    }
}

fn channel(row: &Value) -> ApiResult<Value> {
    let value: Value =
        serde_json::from_str(row["source"].as_str().unwrap_or("")).map_err(ApiError::internal)?;
    Ok(
        json!({ "id": row["id"], "number": row["number"], "name": row["name"], "source": value,
        "epoch": row["epoch"], "hidden": row["hidden"].as_i64().unwrap_or(0) != 0 }),
    )
}

fn channel_by_id(db: &Connection, id: i64) -> ApiResult<Value> {
    channel(
        &rows(db, "SELECT * FROM channels WHERE id=?", [id])?
            .pop()
            .ok_or_else(ApiError::missing)?,
    )
}

async fn channels(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    with_db(state, |db, _| {
        Ok(Json(json!(
            rows(db, "SELECT * FROM channels ORDER BY number,id", [])?
                .iter()
                .map(channel)
                .collect::<Result<Vec<_>, _>>()?
        )))
    })
    .await
}

fn number(value: &Value) -> Option<i64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|n| n.is_finite() && *n > 0.0)
        .map(|n| n as i64)
}

fn name(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(|n| n.chars().take(60).collect())
}

fn last_number(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row("SELECT coalesce(max(number),0) FROM channels", [], |row| {
        row.get(0)
    })
}

async fn create_channel(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult<axum::response::Response> {
    use axum::{http::StatusCode, response::IntoResponse};
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(value)| value);
    let source = source(&body["source"])?;
    let name = name(&body["name"]).ok_or_else(|| ApiError::bad("name required"))?;
    with_db(state, move |db, _| {
        let number = number(&body["number"]).unwrap_or(last_number(db)?.saturating_add(1));
        if db.execute(
            "INSERT OR IGNORE INTO channels (number,name,source,epoch) VALUES (?,?,?,?)",
            params![number, name, source.to_string(), EPOCH],
        )? == 0
        {
            return Ok((
                StatusCode::CONFLICT,
                Json(json!({ "error": "a channel with this source exists" })),
            )
                .into_response());
        }
        Ok(Json(channel_by_id(db, db.last_insert_rowid())?).into_response())
    })
    .await
}

async fn update_channel(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    with_db(state, move |db, _| {
        let current = channel_by_id(db, id)?;
        db.execute(
            "UPDATE channels SET name=?, number=?, hidden=? WHERE id=?",
            params![
                name(&body["name"]).as_deref().or(current["name"].as_str()),
                number(&body["number"]).or(current["number"].as_i64()),
                body["hidden"].as_bool().or(current["hidden"].as_bool()),
                id
            ],
        )?;
        Ok(Json(channel_by_id(db, id)?))
    })
    .await
}

async fn remove_channel(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    library_only(p)?;
    with_db(state, move |db, _| {
        if db.execute("DELETE FROM channels WHERE id=?", [id])? == 0 {
            return Err(ApiError::missing());
        }
        Ok(ok())
    })
    .await
}

#[derive(Clone, Copy)]
struct Program {
    id: i64,
    duration: f64,
}

fn programs(db: &Connection, source: &Value, profile: i64) -> ApiResult<Vec<Program>> {
    let (criterion, arg) = match source["type"].as_str() {
        Some("movies") => ("m.season IS NULL", None),
        Some("shows") => ("m.season IS NOT NULL", None),
        Some("genre") => (
            "m.genres LIKE ?",
            source["value"]
                .as_str()
                .map(|genre| format!("%\"{genre}\"%")),
        ),
        Some("show") => (
            "m.show_key = ?",
            source["value"].as_str().map(str::to_owned),
        ),
        _ => return Ok(Vec::new()),
    };
    let visible = visibility(db, profile)?;
    Ok(db
        .prepare(&format!(
            "SELECT m.id,m.duration*1000 FROM media m WHERE m.missing=0 AND m.kind='video'
        AND m.duration>0 AND {visible} AND {criterion} ORDER BY m.id"
        ))?
        .query_map(params_from_iter(arg.iter()), |row| {
            Ok(Program {
                id: row.get(0)?,
                duration: row.get(1)?,
            })
        })?
        .collect::<Result<_, _>>()?)
}

fn generate_channels(db: &Connection) -> ApiResult<usize> {
    let mut last = last_number(db)?;
    let mut count = 0;
    let mut insert = |name: &str, source: Value, minimum| -> ApiResult<()> {
        if programs(db, &source, 1)?.len() >= minimum {
            let inserted = db.execute(
                "INSERT OR IGNORE INTO channels (number,name,source,epoch) VALUES (?,?,?,?)",
                params![last.saturating_add(1), name, source.to_string(), EPOCH],
            )?;
            last = last.saturating_add(inserted as i64);
            count += inserted;
        }
        Ok(())
    };
    insert("Movies", json!({"type":"movies"}), 2)?;
    insert("TV Shows", json!({"type":"shows"}), 2)?;
    let mut genres = HashMap::<String, usize>::new();
    for row in rows(
        db,
        "SELECT genres FROM media WHERE missing=0 AND kind='video' AND season IS NULL AND duration>0 AND genres IS NOT NULL",
        [],
    )? {
        if let Some(values) = row["genres"]
            .as_str()
            .and_then(|value| serde_json::from_str::<Vec<String>>(value).ok())
        {
            for genre in values {
                *genres.entry(genre).or_default() += 1;
            }
        }
    }
    let mut common: Vec<_> = genres
        .into_iter()
        .filter(|(genre, count)| *count >= 4 && safe(genre))
        .collect();
    common.sort_by(|(ag, an), (bg, bn)| {
        bn.cmp(an)
            .then_with(|| ag.to_lowercase().cmp(&bg.to_lowercase()))
    });
    for (genre, _) in common.into_iter().take(8) {
        insert(&genre, json!({"type":"genre","value":genre}), 4)?;
    }
    for row in rows(db, "SELECT show_key k,min(title) t,count(*) c FROM media WHERE missing=0 AND season IS NOT NULL
        AND duration>0 GROUP BY show_key HAVING c>=3 ORDER BY t", [])? {
        if let (Some(title),Some(key)) = (row["t"].as_str(),row["k"].as_str().filter(|key| safe(key))) {
            insert(title,json!({"type":"show","value":key}),3)?;
        }
    }
    Ok(count)
}

async fn generate(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    with_db(state, |db, _| {
        let tx = db.transaction()?;
        let count = generate_channels(&tx)?;
        tx.commit()?;
        Ok(Json(json!({ "created": count })))
    })
    .await
}

#[derive(Clone, Copy)]
struct Slot {
    id: i64,
    start: f64,
    end: f64,
}

struct Schedule {
    id: i64,
    epoch: f64,
    programs: Vec<Program>,
    size: f64,
}

impl Schedule {
    fn shuffled(&self, cycle: u64) -> Vec<Program> {
        let key = format!("{}:{cycle}", self.id);
        let mut seed = key.bytes().fold(2166136261_u32, |h, byte| {
            (h ^ u32::from(byte)).wrapping_mul(16777619)
        });
        let mut programs = self.programs.clone();
        for pos in (1..programs.len()).rev() {
            seed = seed.wrapping_add(0x6d2b79f5);
            let t = (seed ^ (seed >> 15)).wrapping_mul(1 | seed);
            let t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t)) ^ t;
            let rand = f64::from(t ^ (t >> 14)) / 4294967296.0;
            programs.swap(pos, (rand * (pos + 1) as f64).floor() as usize);
        }
        programs
    }

    fn order(&self, cycle: u64) -> Vec<Program> {
        let mut programs = self.shuffled(cycle);
        if programs.len() >= 3
            && cycle > 0
            && self
                .shuffled(cycle - 1)
                .last()
                .is_some_and(|last| last.id == programs[0].id)
        {
            programs.swap(0, 1);
        }
        programs
    }

    fn now(&self, time: f64) -> Option<(Slot, Slot)> {
        if time < self.epoch || self.size <= 0.0 || !self.size.is_finite() {
            return None;
        }
        let elapsed = time - self.epoch;
        let cycle = (elapsed / self.size).floor() as u64;
        let cursor = elapsed - cycle as f64 * self.size;
        let mut start = time - cursor;
        let order = self.order(cycle);
        for (i, program) in order.iter().enumerate() {
            let end = start + program.duration;
            if time < end {
                let next = order
                    .get(i + 1)
                    .copied()
                    .or_else(|| self.order(cycle.saturating_add(1)).first().copied())?;
                return Some((
                    Slot {
                        id: program.id,
                        start,
                        end,
                    },
                    Slot {
                        id: next.id,
                        start: end,
                        end: end + next.duration,
                    },
                ));
            }
            start = end;
        }
        None
    }
}

pub fn at(query: &HashMap<String, String>) -> f64 {
    query
        .get("at")
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or_else(|| now_ms() as f64)
}

pub fn hours(query: &HashMap<String, String>) -> f64 {
    query
        .get("hours")
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value != 0.0)
        .unwrap_or(3.0)
        .clamp(1.0, 12.0)
}

fn schedule(db: &Connection, channel: &Value, profile: i64) -> ApiResult<Schedule> {
    let programs = programs(db, &channel["source"], profile)?;
    Ok(Schedule {
        id: channel["id"].as_i64().unwrap_or(0),
        epoch: channel["epoch"].as_f64().unwrap_or(EPOCH as f64),
        size: programs.iter().map(|p| p.duration).sum(),
        programs,
    })
}

fn fill_items(
    db: &Connection,
    profile: i64,
    ids: impl Iterator<Item = i64>,
) -> ApiResult<HashMap<i64, Value>> {
    let ids: HashSet<_> = ids.collect();
    let placeholders = vec!["?"; ids.len()].join(",");
    let result = items(
        db,
        profile,
        &format!("AND m.id IN ({placeholders})"),
        params_from_iter(ids),
    )?;
    Ok(result
        .into_iter()
        .filter_map(|item| Some((item["id"].as_i64()?, item)))
        .collect())
}

fn fill(slot: Slot, items: &HashMap<i64, Value>) -> Option<Value> {
    Some(json!({ "item": items.get(&slot.id)?, "start": slot.start, "end": slot.end }))
}

async fn guide(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let at = at(&query);
    let until = at + hours(&query) * 3_600_000.0;
    with_db(state, move |db, _| {
        if setting(db, "tv_generated")?.is_none_or(|value| value.is_empty()) {
            let tx = db.transaction()?;
            generate_channels(&tx)?;
            set_setting(&tx, "tv_generated", "1")?;
            tx.commit()?;
        }
        let mut result = Vec::new();
        for row in rows(db, "SELECT * FROM channels WHERE hidden=0 ORDER BY number,id", [])? {
            let channel = channel(&row)?;
            let schedule = schedule(db, &channel, p.profile)?;
            let Some((current,_)) = schedule.now(at) else { continue };
            let mut slot = current;
            let mut slots = Vec::new();
            for _ in 0..200 {
                slots.push(slot);
                if slot.end >= until || slot.end <= slot.start { break; }
                let Some((next,_)) = schedule.now(slot.end) else { break };
                slot = next;
            }
            let map = fill_items(db, p.profile, slots.iter().map(|s| s.id))?;
            let Some(mut now) = fill(current,&map) else { continue };
            now["offset"] = json!((at-current.start)/1000.0);
            let slots:Vec<_> = slots.into_iter().filter_map(|slot| fill(slot,&map)).collect();
            result.push(json!({ "id": channel["id"], "number": channel["number"], "name": channel["name"], "now": now, "slots": slots }));
        }
        Ok(Json(json!(result)))
    }).await
}

async fn now(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let at = at(&query);
    let empty = || ApiError::not_found("nothing on this channel");
    with_db(state, move |db, _| {
        let row = db.query_row("SELECT id FROM channels WHERE id=? AND hidden=0", [id], |row| row.get::<_,i64>(0)).optional()?.ok_or_else(empty)?;
        let channel = channel_by_id(db,row)?;
        let (current,next) = schedule(db,&channel,p.profile)?.now(at).ok_or_else(empty)?;
        let map = fill_items(db,p.profile,[current.id,next.id].into_iter())?;
        let mut now = fill(current,&map).ok_or_else(empty)?;
        now["offset"] = json!((at-current.start)/1000.0);
        Ok(Json(json!({ "channel": { "id": channel["id"], "number": channel["number"], "name": channel["name"] },
            "now": now, "next": fill(next,&map).ok_or_else(empty)? })))
    }).await
}

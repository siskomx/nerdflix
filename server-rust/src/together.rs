//! Watch together. A room holds one title and one position; each player follows it.
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use axum::{
    Extension, Json,
    extract::{Path, Query, State},
    http::Method,
    routing::{get, post, put},
};
use rand::Rng;
use serde_json::{Value, json};

use crate::{
    auth::Principal,
    http::{Access, Api, ApiError, ApiResult, Shared, with_db},
    playback::playback_row,
};

const ROOMS: usize = 50;
const MEMBERS: usize = 20;
/// Players report every two seconds.
const AWAY: Duration = Duration::from_secs(12);
const EMPTY: Duration = Duration::from_secs(600);
/// No letters or digits that look alike.
const CODE: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";

pub struct Room {
    media: i64,
    title: String,
    pos: f64,
    paused: bool,
    changed: Instant,
    revision: u64,
    by: String,
    members: HashMap<String, (String, Instant)>,
    used: Instant,
}

pub type Rooms = Mutex<HashMap<String, Room>>;

impl Room {
    fn view(&self, code: &str) -> Value {
        let ahead = if self.paused {
            0.0
        } else {
            self.changed.elapsed().as_secs_f64()
        };
        let mut names: Vec<_> = self
            .members
            .values()
            .filter(|(_, seen)| seen.elapsed() < AWAY)
            .map(|(name, _)| name)
            .collect();
        names.sort();
        json!({ "code": code, "mediaId": self.media, "title": self.title, "pos": self.pos + ahead,
            "paused": self.paused, "revision": self.revision, "by": self.by, "members": names })
    }
}

pub fn routes(api: &mut Api) {
    use Access::Profile;
    api.route("/together", Method::POST, Profile, post(open));
    api.route("/together/{code}", Method::GET, Profile, get(follow));
    api.route("/together/{code}", Method::PUT, Profile, put(control));
}

fn position(body: &Value) -> f64 {
    body["pos"]
        .as_f64()
        .filter(|pos| pos.is_finite())
        .unwrap_or(0.0)
        .clamp(0.0, 48.0 * 3600.0)
}

/// The title and the viewer's name, if this profile may watch it.
async fn viewer(state: &Shared, p: Principal, media: i64) -> ApiResult<(String, String)> {
    with_db(state.clone(), move |db, _| {
        let row = playback_row(db, media, p.profile)?;
        let name = db.query_row(
            "SELECT name FROM profiles WHERE id = ?",
            [p.profile],
            |row| row.get(0),
        )?;
        Ok((row["title"].as_str().unwrap_or("").to_owned(), name))
    })
    .await
}

async fn open(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let media = body["mediaId"].as_i64().ok_or_else(ApiError::missing)?;
    let (title, name) = viewer(&state, p, media).await?;
    let mut rooms = state.together.lock().unwrap();
    rooms.retain(|_, room| room.used.elapsed() < EMPTY);
    if rooms.len() >= ROOMS {
        return Err(ApiError::rate("too many rooms are open"));
    }
    let mut random = rand::rng();
    let code: String = (0..8)
        .map(|_| char::from(CODE[random.random_range(0..CODE.len())]))
        .collect();
    let room = Room {
        media,
        title,
        pos: position(&body),
        paused: body["paused"] == true,
        changed: Instant::now(),
        revision: 1,
        by: name,
        members: HashMap::new(),
        used: Instant::now(),
    };
    let view = room.view(&code);
    rooms.insert(code, room);
    Ok(Json(view))
}

/// Finds the room's title first. Its lock must not be held while the database is asked.
fn media_of(state: &Shared, code: &str) -> ApiResult<i64> {
    state
        .together
        .lock()
        .unwrap()
        .get(code)
        .filter(|room| room.used.elapsed() < EMPTY)
        .map(|room| room.media)
        .ok_or_else(|| ApiError::not_found("this room has ended"))
}

async fn follow(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(code): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let (_, name) = viewer(&state, p, media_of(&state, &code)?).await?;
    let mut rooms = state.together.lock().unwrap();
    let room = rooms.get_mut(&code).ok_or_else(ApiError::missing)?;
    room.members.retain(|_, (_, seen)| seen.elapsed() < AWAY);
    if let Some(me) = query.get("me").filter(|me| (8..=64).contains(&me.len())) {
        if !room.members.contains_key(me) && room.members.len() >= MEMBERS {
            return Err(ApiError::rate("this room is full"));
        }
        room.members.insert(me.clone(), (name, Instant::now()));
        room.used = Instant::now();
    }
    Ok(Json(room.view(&code)))
}

async fn control(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(code): Path<String>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let current = media_of(&state, &code)?;
    // Being able to watch the current title is what makes someone part of the room.
    let (_, name) = viewer(&state, p, current).await?;
    let media = body["mediaId"].as_i64().unwrap_or(current);
    let title = if media == current {
        None
    } else {
        Some(viewer(&state, p, media).await?.0)
    };
    let mut rooms = state.together.lock().unwrap();
    let room = rooms.get_mut(&code).ok_or_else(ApiError::missing)?;
    if let Some(title) = title {
        room.media = media;
        room.title = title;
    }
    room.pos = position(&body);
    room.paused = body["paused"] == true;
    room.changed = Instant::now();
    room.used = Instant::now();
    room.revision += 1;
    room.by = name;
    Ok(Json(room.view(&code)))
}

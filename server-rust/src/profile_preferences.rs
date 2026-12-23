use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use axum::{
    Extension, Json,
    extract::State,
    http::{Method, header::CACHE_CONTROL},
    response::IntoResponse,
    routing::{get, post, put},
};
use nerdflix_library_core::preferences::{
    Bookmark, Look, LookPatch, Navigation, SECTIONS, accent_ok, browser_address, content_languages,
    language_code,
};
use rusqlite::Connection;
use serde_json::{Value, json};

use crate::{
    auth::Principal,
    db::{set_setting, setting},
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
};

const LOOK_ERROR: &str =
    "expected theme default|oled|light, accent #rrggbb or empty, autoskip true|false";
const LANG_ERROR: &str = "expected a list of two-letter language codes";
const BOOKMARK_ERROR: &str = "expected up to 200 {t, u} bookmarks with http(s) urls";
const OPEN_TTL: Duration = Duration::from_secs(120);

#[derive(Default)]
pub struct TvOpen(Mutex<HashMap<i64, (Instant, String)>>);

impl TvOpen {
    pub fn clear(&self, profile: i64) {
        if let Ok(mut pending) = self.0.lock() {
            pending.remove(&profile);
        }
    }
}

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile};
    api.route("/profile/navigation", Method::GET, Adults, get(navigation));
    api.route(
        "/profile/navigation",
        Method::PUT,
        Adults,
        put(save_navigation),
    );
    api.route("/profile/langs", Method::GET, Profile, get(langs));
    api.route("/profile/langs", Method::PUT, Adults, put(save_langs));
    api.route("/profile/look", Method::GET, Profile, get(look));
    api.route("/profile/look", Method::PUT, Adults, put(save_look));
    api.route("/profile/bookmarks", Method::GET, Adults, get(bookmarks));
    api.route(
        "/profile/bookmarks",
        Method::PUT,
        Adults,
        put(save_bookmarks),
    );
    api.route("/profile/tv-open", Method::POST, Adults, post(send_to_tv));
    api.route("/profile/tv-open", Method::GET, Adults, get(take_tv_open));
}

pub fn key(profile: i64, name: &str) -> String {
    format!("pref_{profile}_{name}")
}

pub fn remove(db: &Connection, profile: i64) -> rusqlite::Result<()> {
    db.execute(
        "DELETE FROM settings WHERE k IN (?1, ?2, ?3, ?4, ?5)",
        [
            key(profile, "contentLangs"),
            key(profile, "look"),
            key(profile, "bookmarks"),
            key(profile, "navigation"),
            key(profile, "alerts"),
        ],
    )?;
    Ok(())
}

pub fn profile_languages(db: &Connection, profile: i64) -> Vec<String> {
    let codes = setting(db, &key(profile, "contentLangs"))
        .ok()
        .flatten()
        .unwrap_or_default();
    codes
        .split(',')
        .filter(|code| language_code(code))
        .take(8)
        .map(String::from)
        .collect()
}

fn profile_look(db: &Connection, profile: i64) -> Look {
    let raw = setting(db, &key(profile, "look"))
        .ok()
        .flatten()
        .unwrap_or_default();
    let mut look: Look = serde_json::from_str(&raw).unwrap_or_default();
    if !accent_ok(&look.accent) {
        look.accent.clear();
    }
    look
}

async fn langs(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, _| {
        Ok(Json(json!({"langs": profile_languages(db, p.profile)})))
    })
    .await
}

async fn save_langs(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Json(body): Json<Value>,
) -> ApiResult {
    let langs: Vec<String> =
        serde_json::from_value(body["langs"].clone()).map_err(|_| ApiError::bad(LANG_ERROR))?;
    let langs = content_languages(langs).ok_or_else(|| ApiError::bad(LANG_ERROR))?;
    with_db(state, move |db, _| {
        if !crate::account::profile_exists(db, p.profile)? {
            return Err(ApiError::missing());
        }
        set_setting(db, &key(p.profile, "contentLangs"), &langs.join(","))?;
        Ok(Json(json!({"langs": langs})))
    })
    .await
}

async fn look(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, _| {
        Ok(Json(json!(profile_look(db, p.profile))))
    })
    .await
}

async fn save_look(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Json(body): Json<Value>,
) -> ApiResult {
    if !body.is_object()
        || ["theme", "accent", "autoskip"]
            .iter()
            .any(|field| body.get(field).is_some_and(Value::is_null))
    {
        return Err(ApiError::bad(LOOK_ERROR));
    }
    let patch: LookPatch = serde_json::from_value(body).map_err(|_| ApiError::bad(LOOK_ERROR))?;
    with_db(state, move |db, _| {
        if !crate::account::profile_exists(db, p.profile)? {
            return Err(ApiError::missing());
        }
        let mut look = profile_look(db, p.profile);
        look.apply(patch).ok_or_else(|| ApiError::bad(LOOK_ERROR))?;
        set_setting(db, &key(p.profile, "look"), &json!(look).to_string())?;
        Ok(Json(json!(look)))
    })
    .await
}

async fn navigation(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, _| {
        let layout = setting(db, &key(p.profile, "navigation"))?
            .and_then(|s| serde_json::from_str::<Navigation>(&s).ok())
            .filter(Navigation::valid);
        Ok(Json(json!({"sections": SECTIONS, "layout": layout})))
    })
    .await
}

async fn save_navigation(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Json(body): Json<Value>,
) -> ApiResult {
    // Explicit null restores each client's native defaults.
    let layout = serde_json::from_value::<Option<Navigation>>(body)
        .map_err(|_| ApiError::bad("invalid navigation"))?;
    if layout.as_ref().is_some_and(|n| !n.valid()) {
        return Err(ApiError::bad("invalid navigation"));
    }
    with_db(state, move |db, _| {
        if !crate::account::profile_exists(db, p.profile)? {
            return Err(ApiError::missing());
        }
        set_setting(
            db,
            &key(p.profile, "navigation"),
            &json!(layout).to_string(),
        )?;
        Ok(Json(json!({"sections": SECTIONS, "layout": layout})))
    })
    .await
}

async fn bookmarks(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, _| {
        let raw = setting(db, &key(p.profile, "bookmarks"))
            .ok()
            .flatten()
            .unwrap_or_default();
        let mut marks: Vec<Bookmark> = serde_json::from_str(&raw).unwrap_or_default();
        marks.retain(Bookmark::valid);
        Ok(Json(json!(marks)))
    })
    .await
}

async fn save_bookmarks(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Json(body): Json<Value>,
) -> ApiResult {
    let marks: Vec<Bookmark> =
        serde_json::from_value(body).map_err(|_| ApiError::bad(BOOKMARK_ERROR))?;
    if marks.len() > 200 || marks.iter().any(|mark| !mark.valid()) {
        return Err(ApiError::bad(BOOKMARK_ERROR));
    }
    with_db(state, move |db, _| {
        if !crate::account::profile_exists(db, p.profile)? {
            return Err(ApiError::missing());
        }
        let data = json!(marks);
        set_setting(db, &key(p.profile, "bookmarks"), &data.to_string())?;
        Ok(Json(data))
    })
    .await
}

async fn send_to_tv(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Json(body): Json<Value>,
) -> ApiResult {
    let url = body["url"]
        .as_str()
        .and_then(browser_address)
        .ok_or_else(|| ApiError::bad("expected an http(s) address"))?;
    with_db(state, move |db, state| {
        if !crate::account::profile_exists(db, p.profile)? {
            return Err(ApiError::missing());
        }
        let mut pending = state.tv_open.0.lock().map_err(ApiError::internal)?;
        pending.retain(|_, (at, _)| at.elapsed() < OPEN_TTL);
        pending.insert(p.profile, (Instant::now(), url.to_string()));
        Ok(ok())
    })
    .await
}

async fn take_tv_open(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    method: Method,
) -> ApiResult<impl IntoResponse> {
    let mut pending = state.tv_open.0.lock().map_err(ApiError::internal)?;
    let entry = if method == Method::HEAD {
        pending.get(&p.profile).cloned()
    } else {
        pending.remove(&p.profile)
    };
    let url = entry
        .filter(|(at, _)| at.elapsed() < OPEN_TTL)
        .map(|(_, url)| url);
    Ok((
        [(CACHE_CONTROL, "private, no-store")],
        Json(json!({"url": url})),
    ))
}

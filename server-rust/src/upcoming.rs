//! Air dates for the shows in the library, and new episodes of the shows that a profile follows.
use std::{collections::HashMap, sync::atomic::Ordering};

use axum::{
    Extension, Json,
    extract::State,
    http::Method,
    routing::{get, post},
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

use crate::db::{rows, set_setting, setting};
use crate::{
    auth::{Principal, now_ms},
    catalog::{items, show_cards},
    http::{Access, Api, ApiResult, Shared, ok, with_db},
    metadata,
    profile_preferences::key,
};

const STALE_MS: i64 = 12 * 3_600_000;
const NEW_MS: i64 = 30 * 86_400_000;
/// Episodes that arrived after this profile started the show.
const FOLLOWED: &str = "AND m.kind = 'video' AND m.season IS NOT NULL AND coalesce(p.watched, 0) = 0
    AND m.added_at > ? AND m.added_at > (SELECT min(w.updated) FROM progress w JOIN media seen ON seen.id = w.media_id
        WHERE w.profile_id = ? AND seen.show_key = m.show_key AND seen.season IS NOT NULL)
    ORDER BY m.added_at DESC, m.season, m.episode LIMIT 40";

pub fn routes(api: &mut Api) {
    use Access::Profile;
    api.route("/upcoming", Method::GET, Profile, get(upcoming));
    api.route("/alerts", Method::GET, Profile, get(alerts));
    api.route("/alerts/seen", Method::POST, Profile, post(seen));
}

pub fn new_episodes(db: &Connection, profile: i64, since: i64) -> ApiResult<Vec<Value>> {
    let since = since.max(now_ms() - NEW_MS);
    items(db, profile, FOLLOWED, params![since, profile])
}

async fn alerts(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, _| {
        let since = setting(db, &key(p.profile, "alerts"))?
            .and_then(|value| value.parse().ok())
            .unwrap_or(0);
        Ok(Json(
            json!({ "now": now_ms(), "items": new_episodes(db, p.profile, since)? }),
        ))
    })
    .await
}

async fn seen(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    // Episodes that arrived after the list was read stay new.
    let until = body
        .and_then(|Json(body)| body["now"].as_i64())
        .unwrap_or(i64::MAX)
        .min(now_ms());
    with_db(state, move |db, _| {
        set_setting(db, &key(p.profile, "alerts"), &until.to_string())?;
        Ok(ok())
    })
    .await
}

fn episode(value: &Value) -> Option<Value> {
    Some(
        json!({ "date": value["air_date"].as_str()?, "season": value["season_number"].as_i64()?,
        "episode": value["episode_number"].as_i64()?, "name": value["name"] }),
    )
}

async fn upcoming(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    let (list, stale, key) = with_db(state.clone(), move |db, _| {
        let known: HashMap<i64, Value> = rows(db, "SELECT * FROM show_air", [])?
            .into_iter()
            .filter_map(|row| Some((row["tmdb_id"].as_i64()?, row)))
            .collect();
        let mut list = Vec::new();
        let mut stale = Vec::new();
        for show in show_cards(db, p.profile, "")? {
            let Some(id) = show["tmdbId"].as_i64() else {
                continue;
            };
            let row = known.get(&id);
            if row.is_none_or(|row| row["checked"].as_i64().unwrap_or(0) < now_ms() - STALE_MS) {
                stale.push(id);
            }
            for column in ["last", "next"] {
                let Some(air) = row
                    .and_then(|row| serde_json::from_str::<Value>(row[column].as_str()?).ok())
                    .filter(|air| air.is_object())
                else {
                    continue;
                };
                let have: bool = db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM media WHERE missing = 0 AND show_key = ? AND season = ? AND episode = ?)",
                    params![show["key"].as_str(), air["season"].as_i64(), air["episode"].as_i64()],
                    |row| row.get(0),
                )?;
                let mut entry = json!({ "key": show["key"], "title": show["title"], "poster": show["poster"], "have": have });
                entry.as_object_mut().unwrap().extend(air.as_object().unwrap().clone());
                list.push(entry);
            }
        }
        list.sort_by(|a, b| a["date"].as_str().cmp(&b["date"].as_str()));
        Ok((list, stale, metadata::key(db)?))
    })
    .await?;
    let ready = key.is_some();
    let refreshing = !stale.is_empty() && ready;
    if let Some(key) = key.filter(|_| refreshing)
        && !state.air_dates.swap(true, Ordering::AcqRel)
    {
        tokio::spawn(refresh(state, key, stale));
    }
    Ok(Json(
        json!({ "items": list, "refreshing": refreshing, "ready": ready }),
    ))
}

async fn refresh(state: Shared, key: String, shows: Vec<i64>) {
    for id in shows {
        let show = match metadata::get_tmdb(&key, &format!("tv/{id}"), &[]).await {
            Ok(show) => show,
            // TMDB removed it. Remember that, or it would hold up the shows after it every time.
            Err(error) if error.message() == "TMDB 404" => Value::Null,
            // The provider is down or limits requests. Try the rest on the next visit.
            Err(_) => break,
        };
        let text = |name: &str| episode(&show[name]).map(|value| value.to_string());
        let (last, next) = (text("last_episode_to_air"), text("next_episode_to_air"));
        let saved = with_db(state.clone(), move |db, _| {
            Ok(db.execute(
                "INSERT OR REPLACE INTO show_air (tmdb_id, checked, last, next) VALUES (?, ?, ?, ?)",
                params![id, now_ms(), last, next],
            )?)
        });
        if saved.await.is_err() {
            break;
        }
    }
    state.air_dates.store(false, Ordering::Release);
}

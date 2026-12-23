//! Thumbs up and down. They steer the suggestions of the profile that gave them.
use std::collections::HashMap;

use axum::{
    Extension, Json,
    extract::{Path, State},
    http::Method,
    routing::put,
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

use crate::{
    auth::Principal,
    http::{Access, Api, ApiError, ApiResult, Shared, with_db},
    playback::playback_row,
};

pub fn routes(api: &mut Api) {
    api.route(
        "/media/{id}/rating",
        Method::PUT,
        Access::Profile,
        put(rate),
    );
}

/// A vote on an episode is a vote on its show.
pub fn key(row: &Value) -> String {
    if row["season"].is_null() {
        format!("m{}", row["id"])
    } else {
        format!("s{}", row["show_key"].as_str().unwrap_or(""))
    }
}

pub fn votes(db: &Connection, profile: i64) -> rusqlite::Result<HashMap<String, i64>> {
    db.prepare("SELECT k, vote FROM taste WHERE profile_id = ?")?
        .query_map([profile], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect()
}

async fn rate(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let vote = body
        .and_then(|Json(body)| body["vote"].as_i64())
        .filter(|vote| (-1..=1).contains(vote))
        .ok_or_else(|| ApiError::bad("vote must be 1, 0 or -1"))?;
    with_db(state, move |db, _| {
        let key = key(&playback_row(db, id, p.profile)?);
        if vote == 0 {
            db.execute(
                "DELETE FROM taste WHERE profile_id = ? AND k = ?",
                params![p.profile, key],
            )?;
        } else {
            db.execute(
                "INSERT INTO taste (profile_id, k, vote) VALUES (?, ?, ?)
                 ON CONFLICT(profile_id, k) DO UPDATE SET vote = excluded.vote",
                params![p.profile, key, vote],
            )?;
        }
        Ok(Json(json!({ "vote": vote })))
    })
    .await
}

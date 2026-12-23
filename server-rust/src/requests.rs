//! Titles that viewers would like to have. The admin approves or declines them.
use axum::{
    Extension, Json,
    extract::{Path, State},
    http::Method,
    routing::{delete, get, post, put},
};
use rusqlite::params;
use serde_json::{Value, json};

use crate::{
    auth::{Principal, Role, now_ms},
    db::rows,
    http::{Access, Api, ApiError, ApiResult, AppState, Shared, ok, with_db},
};

const OPEN_PER_PROFILE: i64 = 50;

pub fn routes(api: &mut Api) {
    use Access::Adults;
    api.route("/requests", Method::GET, Adults, get(list));
    api.route("/requests", Method::POST, Adults, post(add));
    api.route("/requests/{id}", Method::PUT, Adults, put(decide));
    api.route("/requests/{id}", Method::DELETE, Adults, delete(remove));
}

/// The admin manages everyone's requests. On a desktop host that is the person at that PC.
fn manages(state: &AppState, p: Principal) -> bool {
    p.role == Role::Admin || (p.id.is_some() && p.id == state.local_device_id)
}

/// The profile whose requests this viewer can see, or None for all of them.
fn owner(state: &AppState, p: Principal) -> Option<i64> {
    (!manages(state, p)).then_some(p.profile)
}

async fn list(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, state| {
        let visible = crate::catalog::visibility(db, p.profile)?;
        let mut list = rows(
            db,
            &format!(
                "SELECT r.id, r.title, r.year, r.status, r.created, p.name AS profile,
                 EXISTS(SELECT 1 FROM media m WHERE m.missing = 0 AND {visible} AND m.kind = 'video'
                   AND lower(m.title) = lower(r.title)
                   AND (r.year IS NULL OR m.season IS NOT NULL OR m.year = r.year)) AS available
                 FROM requests r JOIN profiles p ON p.id = r.profile_id
                 WHERE (?1 IS NULL OR r.profile_id = ?1)
                 ORDER BY r.status <> 'open', r.created DESC, r.id DESC LIMIT 500"
            ),
            [owner(state, p)],
        )?;
        for row in &mut list {
            row["available"] = json!(row["available"] == 1);
        }
        Ok(Json(json!({ "manage": manages(state, p), "items": list })))
    })
    .await
}

async fn add(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let title: String = body["title"]
        .as_str()
        .unwrap_or("")
        .trim()
        .chars()
        .filter(|ch| !ch.is_control())
        .take(200)
        .collect();
    if title.is_empty() {
        return Err(ApiError::bad("enter a title"));
    }
    let year = match &body["year"] {
        Value::Null => None,
        year => Some(
            year.as_i64()
                .filter(|year| (1880..=2100).contains(year))
                .ok_or_else(|| ApiError::bad("enter a year such as 1999"))?,
        ),
    };
    with_db(state, move |db, _| {
        let count = |rest: &str, args: &[&dyn rusqlite::ToSql]| {
            db.query_row(
                &format!(
                    "SELECT count(*) FROM requests WHERE status = 'open' AND profile_id = ? {rest}"
                ),
                args,
                |row| row.get::<_, i64>(0),
            )
        };
        if count(
            "AND lower(title) = lower(?) AND year IS ?",
            &[&p.profile, &title, &year],
        )? > 0
        {
            return Err(ApiError::conflict("you already asked for this title"));
        }
        if count("", &[&p.profile])? >= OPEN_PER_PROFILE {
            return Err(ApiError::conflict("too many open requests"));
        }
        db.execute(
            "INSERT INTO requests (profile_id, title, year, created) VALUES (?,?,?,?)",
            params![p.profile, title, year, now_ms()],
        )?;
        Ok(Json(json!({ "id": db.last_insert_rowid() })))
    })
    .await
}

async fn decide(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    if !manages(&state, p) {
        return Err(ApiError::forbidden("only the admin can decide"));
    }
    let status = body
        .and_then(|Json(body)| body["status"].as_str().map(str::to_owned))
        .filter(|status| ["open", "approved", "declined"].contains(&status.as_str()))
        .ok_or_else(|| ApiError::bad("status must be open, approved or declined"))?;
    with_db(state, move |db, _| {
        match db.execute(
            "UPDATE requests SET status = ? WHERE id = ?",
            params![status, id],
        )? {
            0 => Err(ApiError::missing()),
            _ => Ok(ok()),
        }
    })
    .await
}

async fn remove(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    with_db(state, move |db, state| {
        match db.execute(
            "DELETE FROM requests WHERE id = ?1 AND (?2 IS NULL OR profile_id = ?2)",
            params![id, owner(state, p)],
        )? {
            0 => Err(ApiError::missing()),
            _ => Ok(ok()),
        }
    })
    .await
}

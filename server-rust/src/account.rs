use std::net::IpAddr;

use axum::{
    Extension, Json,
    extract::{Path, State},
    http::Method,
    routing::{delete, get, post, put},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;

use crate::{
    auth::{Principal, Role, now_ms, sha, token},
    db::{rows, set_setting, setting},
    http::{Access, Api, ApiError, ApiResult, Limit, Shared, ok, rate_hit, with_db},
};

pub const RATING_LADDER: &[&[&str]] = &[
    &["TV-Y", "G", "TV-G"],
    &["TV-Y7"],
    &["PG", "TV-PG"],
    &["PG-13", "TV-14"],
    &["R", "TV-MA"],
    &["NC-17"],
];
const AVATARS: &[&str] = &[
    "sol",
    "jaguar",
    "aguila",
    "serpiente",
    "calavera",
    "maiz",
    "nopal",
    "colibri",
    "piramide",
    "greca",
];
const LIB_TYPES: &[&str] = &["movies", "shows", "music"];

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile, Public};
    api.route("/me", Method::GET, Profile, get(me));
    api.route("/pair/start", Method::POST, Public, post(pair_start));
    api.route("/pair/poll", Method::POST, Public, post(pair_poll));
    api.route("/pair/approve", Method::POST, Adults, post(pair_approve));
    api.route("/devices", Method::GET, Adults, get(devices));
    api.route("/devices/{id}", Method::PUT, Adults, put(update_device));
    api.route(
        "/devices/{id}",
        Method::DELETE,
        Adults,
        delete(revoke_device),
    );
    api.route("/profiles", Method::GET, Profile, get(profiles));
    api.route("/profiles", Method::POST, Adults, post(create_profile));
    api.route("/profiles/{id}", Method::PUT, Adults, put(update_profile));
    api.route(
        "/profiles/{id}",
        Method::DELETE,
        Adults,
        delete(delete_profile),
    );
    api.route(
        "/profiles/{id}/pin",
        Method::PUT,
        Adults,
        put(set_profile_pin),
    );
    api.route(
        "/profile/pin/verify",
        Method::POST,
        Profile,
        post(verify_profile_pin),
    );
    api.route(
        "/profile/switch",
        Method::GET,
        Profile,
        get(shared_profiles),
    );
    api.route("/profile/switch", Method::POST, Profile, post(open_profile));
    api.route("/pin", Method::GET, Profile, get(get_admin_pin));
    api.route("/pin", Method::PUT, Adults, put(set_admin_pin));
    api.route("/pin/verify", Method::POST, Profile, post(verify_admin_pin));
    api.route("/invites", Method::GET, Profile, get(invites));
    api.route("/invites", Method::POST, Adults, post(create_invite));
    api.route(
        "/invites/{id}",
        Method::DELETE,
        Adults,
        delete(revoke_invite),
    );
    api.route("/invites/redeem", Method::POST, Public, post(redeem_invite));
}

pub fn admin_only(principal: Principal) -> ApiResult<()> {
    if principal.role == Role::Admin {
        Ok(())
    } else {
        Err(ApiError::forbidden("admin only"))
    }
}

pub fn library_only(principal: Principal) -> ApiResult<()> {
    if principal.role == Role::Manager {
        Ok(())
    } else {
        admin_only(principal)
    }
}

pub fn profile_exists(db: &Connection, id: i64) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM profiles WHERE id = ?)",
        [id],
        |row| row.get(0),
    )
}

fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|value| value.is_finite())
}

fn integer(value: &Value) -> Option<i64> {
    let value = number(value)?;
    (value.fract() == 0.0 && value >= i64::MIN as f64 && value < i64::MAX as f64)
        .then_some(value as i64)
}

fn text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(value) => value.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(values) => values.iter().map(text).collect::<Vec<_>>().join(","),
        _ => value.to_string(),
    }
}

async fn me(State(state): State<Shared>, Extension(principal): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, state| {
        let profile = db
            .query_row(
                "SELECT name, pin, kids FROM profiles WHERE id = ?",
                [principal.profile],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, bool>(2)?,
                    ))
                },
            )
            .optional()?;
        let mut result = json!(principal);
        result["profileName"] = json!(profile.as_ref().map_or("Profile", |row| &row.0));
        result["profileKids"] = json!(profile.as_ref().map(|row| row.2));
        if let Some(today) = crate::screen_time::today(db, principal.profile)? {
            result["screenTime"] = today;
        }
        if state.capabilities.embedded() {
            result["canRecord"] =
                json!(state.capabilities.dvr && crate::recordings::can_manage(state, principal));
        }
        result["locked"] = json!(
            profile
                .as_ref()
                .and_then(|row| row.1.as_deref())
                .is_some_and(|pin| !pin.is_empty())
        );
        // An admin always may, so only a profile that was given the permission needs telling.
        if principal.role == crate::auth::Role::Device && crate::copies::may_copy(db, principal)? {
            result["canCopy"] = json!(true);
        }
        // Kept apart from `locked`, which would shut the admin out of Settings.
        if principal.profile == 1 && stored_pin(db, 1)?.is_some() {
            result["adminPin"] = json!(true);
        }
        Ok(Json(result))
    })
    .await
}

async fn pair_start(State(state): State<Shared>, body: Option<Json<Value>>) -> ApiResult {
    let name = body.map_or_else(String::new, |Json(body)| text(&body["name"]));
    state
        .auth
        .start_pairing(&name, false)
        .map(|pair| Json(json!(pair)))
        .ok_or_else(|| ApiError::rate("too many pending pairings"))
}

async fn pair_poll(State(state): State<Shared>, body: Option<Json<Value>>) -> Json<Value> {
    let body = body.map_or(Value::Null, |Json(value)| value);
    Json(json!(
        state
            .auth
            .poll(&text(&body["code"]), &text(&body["pollSecret"]))
    ))
}

async fn pair_approve(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let body = body.map_or(Value::Null, |Json(value)| value);
    let profile = if principal.role == Role::Admin && !body["profileId"].is_null() {
        integer(&body["profileId"]).ok_or_else(|| ApiError::bad("unknown profile"))?
    } else {
        principal.profile
    };
    let code = text(&body["code"]);
    if !nerdflix_library_core::client_actions::valid_pair_code(&code) {
        return Err(ApiError::bad(
            "Enter the six digits shown on the other device.",
        ));
    }
    with_db(state, move |db, state| {
        // A device approved from here would outlive the shared TV's own sign-in.
        let opened = db
            .query_row(
                "SELECT opened FROM devices WHERE id = ?",
                [principal.id],
                |row| row.get::<_, bool>(0),
            )
            .optional()?;
        if opened == Some(true) {
            return Err(ApiError::forbidden(
                "a profile opened on a shared TV cannot approve devices",
            ));
        }
        if !profile_exists(db, profile)? {
            return Err(ApiError::bad("unknown profile"));
        }
        let name = state
            .auth
            .approve(
                db,
                &code,
                profile,
                principal.role == Role::Admin && profile == 1 && !state.capabilities.embedded(),
            )?
            .ok_or_else(|| ApiError::not_found("unknown or expired code"))?;
        Ok(Json(json!({ "name": name })))
    })
    .await
}

async fn devices(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
) -> ApiResult {
    with_db(state, move |db, _| {
        let profile = (principal.role != Role::Admin).then_some(principal.profile);
        Ok(Json(json!(rows(
            db,
            "SELECT id, name, created_at, last_seen, profile_id, admin, shared IS NOT NULL shared FROM devices
             WHERE (?1 IS NULL OR profile_id = ?1) ORDER BY id",
            [profile]
        )?)))
    })
    .await
}

async fn update_device(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(principal)?;
    let body = body.map_or(Value::Null, |Json(value)| value);
    if let Some(name) = body["name"].as_str() {
        let name: String = name.trim().chars().take(60).collect();
        if name.is_empty() {
            return Err(ApiError::bad("name is required"));
        }
        return with_db(state, move |db, _| {
            changed(db.execute(
                "UPDATE devices SET name = ? WHERE id = ?",
                params![name, id],
            )?)
        })
        .await;
    }
    if let Some(shared) = body["shared"].as_bool() {
        return share_device(state, id, shared).await;
    }
    let fallback = body["admin"]
        .as_bool()
        .map(|value| json!(if value { "admin" } else { "device" }));
    let role = body
        .get("role")
        .filter(|value| !value.is_null())
        .or(fallback.as_ref());
    let update = if let Some(role) = role {
        if principal.root != Some(true) {
            return Err(ApiError::forbidden("only the admin token can change this"));
        }
        let role = match role.as_str() {
            Some("admin") => 1,
            Some("manager") => 2,
            Some("device") => 0,
            _ => return Err(ApiError::bad("role must be admin, manager or device")),
        };
        ("admin", role)
    } else {
        (
            "profile_id",
            integer(&body["profileId"]).ok_or_else(|| ApiError::bad("unknown profile"))?,
        )
    };
    with_db(state, move |db, _| {
        let (column, value) = update;
        if column == "profile_id" && !profile_exists(db, value)? {
            return Err(ApiError::bad("unknown profile"));
        }
        // Admin and manager devices always act as the first profile, so moving one
        // to another profile must also take that role away.
        let demote = column == "profile_id" && value != 1;
        changed(db.execute(
            &format!(
                "UPDATE devices SET {column} = ?{} WHERE id = ?",
                if demote { ", admin = 0" } else { "" }
            ),
            params![value, id],
        )?)
    })
    .await
}

async fn revoke_device(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    admin_only(principal)?;
    with_db(state, move |db, state| {
        // A shared TV is one device to its owner, so every profile opened on it goes too.
        let revoked = removed_devices(
            db,
            "DELETE FROM devices WHERE id = ?1 OR shared = (SELECT shared FROM devices WHERE id = ?1) RETURNING id",
            [id],
        )?;
        state.playback.stop_devices(&revoked);
        changed(revoked.len())
    })
    .await
}

async fn share_device(state: Shared, id: i64, shared: bool) -> ApiResult {
    with_db(state, move |db, state| {
        if shared {
            return changed(db.execute(
                "UPDATE devices SET shared = coalesce(shared, ?) WHERE id = ?",
                params![token::<16>(), id],
            )?);
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let key: Option<String> = tx
            .query_row("SELECT shared FROM devices WHERE id = ?", [id], |row| {
                row.get(0)
            })
            .optional()?
            .ok_or_else(ApiError::missing)?;
        let revoked = removed_devices(
            &tx,
            "DELETE FROM devices WHERE shared = ? AND opened = 1 RETURNING id",
            [&key],
        )?;
        tx.execute("UPDATE devices SET shared = NULL WHERE shared = ?", [&key])?;
        tx.commit()?;
        state.playback.stop_devices(&revoked);
        Ok(ok())
    })
    .await
}

/// The key of the shared TV this device belongs to, if the admin marked it as one.
fn shared_key(db: &Connection, principal: Principal) -> rusqlite::Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT shared FROM devices WHERE id = ?",
            [principal.id],
            |row| row.get(0),
        )
        .optional()?
        .flatten())
}

/// The PIN that guards a profile. The admin profile's is kept with the settings.
fn stored_pin(db: &Connection, profile: i64) -> rusqlite::Result<Option<String>> {
    let pin = if profile == 1 {
        setting(db, "admin_pin")?
    } else {
        db.query_row("SELECT pin FROM profiles WHERE id = ?", [profile], |row| {
            row.get(0)
        })
        .optional()?
        .flatten()
    };
    Ok(pin.filter(|pin| !pin.is_empty()))
}

fn is_kids(db: &Connection, profile: i64) -> rusqlite::Result<Option<bool>> {
    db.query_row(
        "SELECT kids <> 0 FROM profiles WHERE id = ?",
        [profile],
        |row| row.get(0),
    )
    .optional()
}

/// A child may not reach a grown-up's profile that has no PIN to stop them.
fn may_open(from_kids: bool, to_kids: bool, locked: bool) -> bool {
    !from_kids || to_kids || locked
}

async fn shared_profiles(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
) -> ApiResult {
    with_db(state, move |db, _| {
        if shared_key(db, principal)?.is_none() {
            return Ok(Json(json!({ "shared": false, "profiles": [] })));
        }
        let from_kids = is_kids(db, principal.profile)?.unwrap_or(true);
        let list = db
            .prepare("SELECT id, name, kids <> 0 FROM profiles ORDER BY id")?
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut profiles = Vec::with_capacity(list.len());
        for (id, name, kids) in list {
            let locked = stored_pin(db, id)?.is_some();
            profiles.push(json!({
                "id": id, "name": name, "kids": kids, "locked": locked,
                "allowed": may_open(from_kids, kids, locked),
            }));
        }
        Ok(Json(json!({ "shared": true, "profiles": profiles })))
    })
    .await
}

/// Signs a shared TV in to another profile. Never as an admin device, whatever the TV itself is.
async fn open_profile(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    Extension(ip): Extension<IpAddr>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let body = body.map_or(Value::Null, |Json(value)| value);
    let id = integer(&body["id"]).ok_or_else(|| ApiError::bad("unknown profile"))?;
    let stored = with_db(state.clone(), move |db, _| {
        if shared_key(db, principal)?.is_none() {
            return Err(ApiError::forbidden("this device is not a shared TV"));
        }
        let kids = is_kids(db, id)?.ok_or_else(|| ApiError::bad("unknown profile"))?;
        let stored = stored_pin(db, id)?;
        let from_kids = is_kids(db, principal.profile)?.unwrap_or(true);
        if !may_open(from_kids, kids, stored.is_some()) {
            return Err(ApiError::forbidden("add a PIN to this profile first"));
        }
        Ok(stored)
    })
    .await?;
    if stored.is_some() {
        rate_hit(&state, Limit::Pin, ip)?;
        let _ = check_pin(stored, valid_pin(&body["pin"]).map(str::to_owned)).await?;
    }
    with_db(state, move |db, state| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Sharing may have been turned off while the PIN was checked.
        let key = shared_key(&tx, principal)?
            .ok_or_else(|| ApiError::forbidden("this device is not a shared TV"))?;
        // One sign-in per profile, so repeated switching does not pile up devices.
        let replaced = removed_devices(
            &tx,
            "DELETE FROM devices WHERE shared = ? AND opened = 1 AND profile_id = ? AND id <> ? RETURNING id",
            params![key, id, principal.id],
        )?;
        let secret = token::<32>();
        if tx.execute(
            "INSERT INTO devices (name, token_hash, created_at, profile_id, invite_id, shared, opened)
             SELECT d.name, ?1, ?2, p.id, d.invite_id, d.shared, 1 FROM devices d, profiles p WHERE d.id = ?3 AND p.id = ?4",
            params![hex::encode(sha(&secret)), now_ms(), principal.id, id],
        )? == 0
        {
            return Err(ApiError::bad("unknown profile"));
        }
        tx.commit()?;
        state.playback.stop_devices(&replaced);
        Ok(Json(json!({ "token": secret })))
    })
    .await
}

fn changed(count: usize) -> ApiResult {
    if count == 0 {
        Err(ApiError::missing())
    } else {
        Ok(ok())
    }
}

fn profile_json(row: &Value) -> Value {
    let mut profile = json!({
        "id": row["id"], "name": row["name"], "kids": row["kids"].as_i64().unwrap_or(0) != 0,
        "maxRating": row["max_rating"], "types": row["libraries"].as_str().and_then(|value| serde_json::from_str::<Value>(value).ok()),
        "avatar": row["avatar"], "locked": row["pin"].as_str().is_some_and(|value| !value.is_empty()),
        "maxStreams": row["max_streams"], "maxHeight": row["max_height"],
        "hoursFrom": row["hours_from"], "hoursTo": row["hours_to"],
    });
    if let Some(ids) = row["library_ids"].as_str() {
        profile["libraryIds"] = serde_json::from_str(ids).unwrap_or_else(|_| json!([]));
    }
    if row["can_copy"].as_i64().unwrap_or(0) != 0 {
        profile["canCopy"] = json!(true);
    }
    if !row["daily_minutes"].is_null() {
        profile["dailyMinutes"] = row["daily_minutes"].clone();
    }
    profile
}

async fn profiles(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
) -> ApiResult {
    admin_only(principal)?;
    with_db(state, |db, _| {
        let profiles: Vec<_> = rows(db, "SELECT * FROM profiles ORDER BY id", [])?
            .iter()
            .map(|row| {
                let mut profile = profile_json(row);
                if let Some(today) = crate::screen_time::today(db, row["id"].as_i64().unwrap_or(0))?
                {
                    profile["screenTime"] = today;
                }
                Ok(profile)
            })
            .collect::<ApiResult<_>>()?;
        Ok(Json(json!(profiles)))
    })
    .await
}

#[derive(Default)]
struct ProfileChanges {
    name: Option<String>,
    kids: Option<bool>,
    rating: Option<Option<String>>,
    libraries: Option<Option<String>>,
    avatar: Option<Option<String>>,
}

fn profile_changes(body: &Value) -> ApiResult<ProfileChanges> {
    if !body.is_object() && !body.is_array() {
        return Err(ApiError::bad("body must be an object"));
    }
    let name = body
        .get("name")
        .map(|value| {
            value
                .as_str()
                .filter(|name| !name.trim().is_empty() && name.encode_utf16().count() <= 40)
                .map(|name| name.trim().to_owned())
                .ok_or_else(|| ApiError::bad("bad name"))
        })
        .transpose()?;
    let kids = body
        .get("kids")
        .map(|value| value.as_bool().ok_or_else(|| ApiError::bad("bad kids")))
        .transpose()?;
    let allowed = |key, allowed: &[&str]| {
        body.get(key)
            .map(|value| {
                if value.is_null() {
                    return Ok(None);
                }
                value
                    .as_str()
                    .filter(|value| allowed.contains(value))
                    .map(|value| Some(value.to_owned()))
                    .ok_or_else(|| ApiError::bad(format!("bad {key}")))
            })
            .transpose()
    };
    let ratings: Vec<_> = RATING_LADDER
        .iter()
        .flat_map(|group| group.iter().copied())
        .collect();
    let rating = allowed("maxRating", &ratings)?;
    let avatar = allowed("avatar", AVATARS)?;
    let libraries = body
        .get("types")
        .map(|value| {
            if value.is_null() {
                return Ok(None);
            }
            if value.as_array().is_some_and(|values| {
                values
                    .iter()
                    .all(|value| value.as_str().is_some_and(|ty| LIB_TYPES.contains(&ty)))
            }) {
                Ok(Some(value.to_string()))
            } else {
                Err(ApiError::bad("bad types"))
            }
        })
        .transpose()?;
    Ok(ProfileChanges {
        name,
        kids,
        rating,
        libraries,
        avatar,
    })
}

fn profile_by_id(db: &Connection, id: i64) -> ApiResult<Value> {
    rows(db, "SELECT * FROM profiles WHERE id = ?", [id])?
        .pop()
        .ok_or_else(ApiError::missing)
}

async fn create_profile(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(principal)?;
    let patch = profile_changes(&body.map_or(Value::Null, |Json(value)| value))?;
    let name = patch.name.ok_or_else(|| ApiError::bad("name required"))?;
    with_db(state, move |db, _| {
        let id = db.prepare("INSERT INTO profiles (name, kids, max_rating, libraries, avatar, created_at) VALUES (?, ?, ?, ?, ?, ?)")?
            .insert(params![name, patch.kids.unwrap_or(false), patch.rating.flatten(), patch.libraries.flatten(), patch.avatar.flatten(), now_ms()])?;
        Ok(Json(profile_json(&profile_by_id(db, id)?)))
    }).await
}

async fn update_profile(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(principal)?;
    let body = body.map_or(Value::Null, |Json(value)| value);
    let patch = profile_changes(&body)?;
    with_db(state, move |db, _| {
        let current = profile_by_id(db, id)?;
        let limit = |key, column, minimum, maximum| {
            match body.get(key) {
                None => Ok(current[column].as_i64()),
                Some(Value::Null) => Ok(None),
                Some(value) => value.as_f64().and_then(|n| {
                    (n.fract() == 0.0 && n >= minimum && n <= maximum).then_some(Some(n as i64))
                }).ok_or_else(|| ApiError::bad(format!("bad {key}"))),
            }
        };
        let streams = limit("maxStreams", "max_streams", 1.0, 20.0)?;
        let height = limit("maxHeight", "max_height", 240.0, 4320.0)?;
        let from = limit("hoursFrom", "hours_from", 0.0, 23.0)?;
        let to = limit("hoursTo", "hours_to", 0.0, 23.0)?;
        let daily = limit("dailyMinutes", "daily_minutes", 1.0, 1440.0)?;
        if let Some(zone) = body["timezone"].as_str() {
            zone.parse::<chrono_tz::Tz>().map_err(|_| ApiError::bad("bad timezone"))?;
            crate::db::set_setting(db, "timezone", zone)?;
        }
        if let Some(minutes) = body["extraMinutes"].as_i64().filter(|minutes| (1..=1440).contains(minutes)) {
            crate::screen_time::add(db, id, minutes as f64 * -60.0)?;
        }
        let copy = match body.get("canCopy") {
            None => current["can_copy"] != 0,
            Some(value) => value.as_bool().ok_or_else(|| ApiError::bad("bad canCopy"))?,
        };
        if from.is_some() != to.is_some() || (from.is_some() && from == to) {
            return Err(ApiError::bad("set both allowed hours, with different start and end"));
        }
        if id == 1 && (patch.kids == Some(true) || matches!(patch.rating, Some(Some(_))) || matches!(patch.libraries, Some(Some(_)))) {
            return Err(ApiError::bad("the admin profile cannot be restricted"));
        }
        let library_ids = match body.get("libraryIds") {
            None => current["library_ids"].as_str().map(str::to_owned),
            Some(Value::Null) => None,
            Some(_) if id == 1 => return Err(ApiError::bad("the admin profile cannot be restricted")),
            Some(value) => {
                let ids: Vec<i64> = serde_json::from_value(value.clone())
                    .map_err(|_| ApiError::bad("bad libraryIds"))?;
                for library in &ids {
                    if !db.query_row("SELECT EXISTS(SELECT 1 FROM libraries WHERE id = ?)", [library], |row| row.get::<_, bool>(0))? {
                        return Err(ApiError::bad("unknown library"));
                    }
                }
                Some(json!(ids).to_string())
            }
        };
        let string = |value: Option<Option<String>>, column: &str| value.unwrap_or_else(|| current[column].as_str().map(str::to_owned));
        db.execute(
            "UPDATE profiles SET name=?, kids=?, max_rating=?, libraries=?, avatar=?, max_streams=?, max_height=?,
             hours_from=?, hours_to=?, library_ids=?, daily_minutes=?, can_copy=? WHERE id=?",
            params![patch.name.as_deref().or(current["name"].as_str()), patch.kids.unwrap_or(current["kids"] != 0),
                string(patch.rating, "max_rating"), string(patch.libraries, "libraries"), string(patch.avatar, "avatar"),
                streams, height, from, to, library_ids, daily, copy, id],
        )?;
        Ok(Json(profile_json(&profile_by_id(db, id)?)))
    }).await
}

fn removed_devices(
    db: &Connection,
    delete: &str,
    args: impl rusqlite::Params,
) -> rusqlite::Result<Vec<i64>> {
    db.prepare(delete)?
        .query_map(args, |row| row.get(0))?
        .collect()
}

async fn delete_profile(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    admin_only(principal)?;
    if id == 1 {
        return Err(ApiError::bad("the admin profile cannot be deleted"));
    }
    with_db(state, move |db, state| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Sign its devices out: on the admin profile they would see everything. Devices promoted to admin or
        // manager, and this host's own player, do not depend on the profile and stay.
        let revoked = removed_devices(
            &tx,
            "DELETE FROM devices WHERE profile_id = ?1 AND admin = 0 AND id IS NOT ?2 RETURNING id",
            params![id, state.local_device_id],
        )?;
        tx.execute(
            "UPDATE devices SET profile_id = 1 WHERE profile_id = ?",
            [id],
        )?;
        let count = tx.execute("DELETE FROM profiles WHERE id = ?", [id])?;
        crate::profile_preferences::remove(&tx, id)?;
        tx.commit()?;
        state.playback.stop_devices(&revoked);
        state.tv_open.clear(id);
        state.receivers.clear(id);
        changed(count)
    })
    .await
}

fn valid_pin(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|pin| (4..=8).contains(&pin.len()) && pin.bytes().all(|byte| byte.is_ascii_digit()))
}

fn pin_value(body: Option<Json<Value>>) -> ApiResult<Option<String>> {
    match body.as_ref().and_then(|Json(value)| value.get("pin")) {
        Some(Value::Null) => Ok(None),
        Some(value) => valid_pin(value)
            .map(|pin| Some(pin.into()))
            .ok_or_else(|| ApiError::bad("PIN must be 4 to 8 digits")),
        None => Err(ApiError::bad("PIN must be 4 to 8 digits")),
    }
}

fn pin_hash(pin: &str, salt: &[u8]) -> [u8; 32] {
    let mut result = [0; 32];
    let params =
        scrypt::Params::new(14, 8, 1, result.len()).expect("Node-compatible scrypt parameters");
    scrypt::scrypt(pin.as_bytes(), salt, &params, &mut result).expect("fixed-size output");
    result
}

async fn hash_pin(pin: Option<String>) -> ApiResult<Option<String>> {
    tokio::task::spawn_blocking(move || {
        pin.map(|pin| {
            let salt = rand::random::<[u8; 16]>();
            format!(
                "{}:{}",
                hex::encode(salt),
                hex::encode(pin_hash(&pin, &salt))
            )
        })
    })
    .await
    .map_err(ApiError::internal)
}

async fn check_pin(stored: Option<String>, pin: Option<String>) -> ApiResult {
    let Some(stored) = stored.filter(|s| !s.is_empty()) else {
        return Ok(ok());
    };
    let valid = tokio::task::spawn_blocking(move || {
        let (salt, hash) = stored.split_once(':')?;
        let salt = hex::decode(salt).ok()?;
        let hash: [u8; 32] = hex::decode(hash).ok()?.try_into().ok()?;
        Some(bool::from(hash.ct_eq(&pin_hash(&pin?, &salt))))
    })
    .await
    .map_err(ApiError::internal)?;
    if valid == Some(true) {
        Ok(ok())
    } else {
        Err(ApiError::forbidden("wrong PIN"))
    }
}

async fn get_admin_pin(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
) -> ApiResult {
    admin_only(principal)?;
    with_db(state, |db, _| {
        Ok(Json(
            json!({ "set": setting(db, "admin_pin")?.is_some_and(|pin| !pin.is_empty()) }),
        ))
    })
    .await
}

async fn set_admin_pin(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(principal)?;
    if principal.profile != 1 {
        return Err(ApiError::forbidden("switch to the admin profile first"));
    }
    let hash = hash_pin(pin_value(body)?).await?;
    with_db(state, move |db, _| {
        if let Some(ref hash) = hash {
            set_setting(db, "admin_pin", hash)?;
        } else {
            db.execute("DELETE FROM settings WHERE k = 'admin_pin'", [])?;
        }
        Ok(Json(json!({ "set": hash.is_some() })))
    })
    .await
}

async fn set_profile_pin(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(principal)?;
    if id == 1 {
        return Err(ApiError::bad("use the admin PIN for the admin profile"));
    }
    if !with_db(state.clone(), move |db, _| Ok(profile_exists(db, id)?)).await? {
        return Err(ApiError::missing());
    }
    let hash = hash_pin(pin_value(body)?).await?;
    with_db(state, move |db, _| {
        if db.execute(
            "UPDATE profiles SET pin = ? WHERE id = ?",
            params![hash, id],
        )? == 0
        {
            return Err(ApiError::missing());
        }
        Ok(Json(json!({ "locked": hash.is_some() })))
    })
    .await
}

async fn verify_admin_pin(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    Extension(ip): Extension<IpAddr>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(principal)?;
    rate_hit(&state, Limit::Pin, ip)?;
    let pin = body.and_then(|Json(value)| valid_pin(&value["pin"]).map(str::to_owned));
    let stored = with_db(state, |db, _| Ok(setting(db, "admin_pin")?)).await?;
    check_pin(stored, pin).await
}

async fn verify_profile_pin(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    Extension(ip): Extension<IpAddr>,
    body: Option<Json<Value>>,
) -> ApiResult {
    rate_hit(&state, Limit::Pin, ip)?;
    let pin = body.and_then(|Json(value)| valid_pin(&value["pin"]).map(str::to_owned));
    let stored = with_db(state, move |db, _| Ok(stored_pin(db, principal.profile)?)).await?;
    check_pin(stored, pin).await
}

async fn invites(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
) -> ApiResult {
    admin_only(principal)?;
    with_db(state, |db, _| Ok(Json(json!(rows(db,
        "SELECT i.id, i.label, i.profile_id profileId, p.name profile, i.expires, i.max_uses maxUses, i.uses
         FROM invites i JOIN profiles p ON p.id = i.profile_id ORDER BY i.id DESC", [])?)))).await
}

async fn create_invite(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(principal)?;
    let body = body.map_or(Value::Null, |Json(value)| value);
    let profile = integer(&body["profileId"]).ok_or_else(|| ApiError::bad("unknown profile"))?;
    let label: String = text(&body["label"]).chars().take(60).collect();
    let bounded = |key: &str, default, max| {
        number(&body[key])
            .map(|n| n.floor() as i64)
            .filter(|n| *n != 0)
            .unwrap_or(default)
            .clamp(1, max)
    };
    let max_uses = bounded("maxUses", 1, 10);
    let expires = now_ms() + bounded("hours", 72, 720) * 3_600_000;
    let code = token::<18>();
    with_db(state, move |db, _| {
        if !profile_exists(db, profile)? {
            return Err(ApiError::bad("unknown profile"));
        }
        let id = db.prepare("INSERT INTO invites (code_hash, profile_id, label, expires, max_uses, created) VALUES (?, ?, ?, ?, ?, ?)")?
            .insert(params![hex::encode(sha(&code)), profile, label, expires, max_uses, now_ms()])?;
        Ok(Json(json!({ "id": id, "code": code, "expires": expires, "maxUses": max_uses })))
    }).await
}

async fn revoke_invite(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    admin_only(principal)?;
    with_db(state, move |db, state| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let revoked = removed_devices(
            &tx,
            "DELETE FROM devices WHERE invite_id = ? RETURNING id",
            [id],
        )?;
        let removed = tx.execute("DELETE FROM invites WHERE id = ?", [id])?;
        tx.commit()?;
        state.playback.stop_devices(&revoked);
        changed(removed)
    })
    .await
}

async fn redeem_invite(State(state): State<Shared>, body: Option<Json<Value>>) -> ApiResult {
    let body = body.map_or(Value::Null, |Json(value)| value);
    let code = hex::encode(sha(&text(&body["code"])));
    let mut name: String = text(&body["name"]).chars().take(60).collect();
    if name.is_empty() {
        name.push_str("invited device");
    }
    with_db(state, move |db, _| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = now_ms();
        let (id, profile) = tx.query_row(
            "SELECT id, profile_id FROM invites WHERE code_hash = ? AND expires > ? AND uses < max_uses",
            params![code, now], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        ).optional()?.ok_or_else(|| ApiError::not_found("this invite is invalid, expired or already used"))?;
        let secret = token::<32>();
        tx.execute("INSERT INTO devices (name, token_hash, created_at, profile_id, invite_id) VALUES (?, ?, ?, ?, ?)",
            params![name, hex::encode(sha(&secret)), now, profile, id])?;
        tx.execute("UPDATE invites SET uses = uses + 1 WHERE id = ?", [id])?;
        tx.commit()?;
        Ok(Json(json!({ "token": secret })))
    }).await
}

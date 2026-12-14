use std::{
    collections::{HashMap, HashSet},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Extension, Json,
    extract::{Query, State},
    http::Method,
    routing::{get, post, put},
};
use regex::Regex;
use rusqlite::OptionalExtension;
use serde_json::{Value, json};

use crate::{
    account::{admin_only, library_only},
    admin::CLIENT,
    auth::{Principal, Role, now_ms},
    db::{rows, set_setting, setting},
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
};

#[derive(Default)]
pub struct Runtime {
    handoffs: Mutex<HashMap<i64, (Instant, Value)>>,
    update: tokio::sync::Mutex<Option<(Instant, Value)>>,
}

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile};
    api.route("/activity", Method::GET, Profile, get(activity));
    api.route("/handoff", Method::GET, Profile, get(take_handoff));
    api.route("/handoff", Method::POST, Adults, post(handoff));
    api.route("/scrobble", Method::GET, Adults, get(scrobble));
    api.route("/scrobble", Method::PUT, Adults, put(set_scrobble));
    api.route("/scrobble", Method::POST, Adults, post(submit_scrobble));
    api.route("/youtube/search", Method::GET, Adults, get(youtube));
    api.route("/update", Method::GET, Profile, get(update));
    api.route("/library/duplicates", Method::GET, Adults, get(duplicates));
}

async fn activity(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    with_db(state,|db,state|{
        let mut active=Vec::new();
        for(device,profile,item,since)in state.playback.activity(){
            let name=db.query_row("SELECT name FROM profiles WHERE id=?",[profile],|r|r.get::<_,String>(0)).optional()?.unwrap_or_else(||"?".into());
            let title=db.query_row("SELECT title FROM media WHERE id=?",[item],|r|r.get::<_,String>(0)).optional()?.unwrap_or_default();
            let device=if let Some(device)=device{db.query_row("SELECT name FROM devices WHERE id=?",[device],|r|r.get::<_,String>(0))
                .optional()?.unwrap_or_else(||"device".into())}else{"Admin token".into()};
            active.push(json!({"profile":name,"title":title,"since":since,"device":device}));
        }
        active.sort_by_key(|row|std::cmp::Reverse(row["since"].as_i64()));
        let recent=rows(db,"SELECT pr.name profile,m.title,m.season,m.episode,p.pos,p.duration,p.watched=1 watched,p.updated
            FROM progress p JOIN media m ON m.id=p.media_id JOIN profiles pr ON pr.id=p.profile_id ORDER BY p.updated DESC LIMIT 50",[])?;
        Ok(Json(json!({"now":active,"recent":recent})))
    }).await
}

async fn handoff(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let missing = || ApiError::bad("unknown device or item");
    let device = body["deviceId"]
        .as_i64()
        .or_else(|| body["deviceId"].as_str()?.parse().ok())
        .ok_or_else(missing)?;
    let item = body["itemId"].as_i64().ok_or_else(missing)?;
    let pos = body["pos"]
        .as_f64()
        .or_else(|| body["pos"].as_str()?.parse().ok())
        .filter(|v| v.is_finite())
        .unwrap_or(0.0)
        .max(0.0);
    with_db(state, move |db, state| {
        let profile = db
            .query_row("SELECT profile_id FROM devices WHERE id=?", [device], |r| {
                r.get::<_, i64>(0)
            })
            .optional()?
            .ok_or_else(missing)?;
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM media WHERE id=?)",
            [item],
            |row| row.get::<_, bool>(0),
        )? {
            return Err(missing());
        }
        if p.role != Role::Admin && p.profile != profile {
            return Err(ApiError::forbidden("not your device"));
        }
        let mut queue = state.extras.handoffs.lock().unwrap();
        queue.retain(|_, (at, _)| at.elapsed() < Duration::from_secs(120));
        queue.insert(device, (Instant::now(), json!({"itemId":item,"pos":pos})));
        Ok(ok())
    })
    .await
}

async fn take_handoff(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    method: Method,
) -> Json<Value> {
    let handoff = p.id.and_then(|id| {
        let mut queue = state.extras.handoffs.lock().unwrap();
        if method == Method::HEAD {
            queue.get(&id).cloned()
        } else {
            queue.remove(&id)
        }
    });
    let handoff = handoff
        .filter(|(at, _)| at.elapsed() < Duration::from_secs(120))
        .map(|(_, value)| value)
        .unwrap_or_else(|| json!({}));
    Json(handoff)
}

async fn scrobble(State(state): State<Shared>) -> ApiResult {
    with_db(state, |db, _| {
        Ok(Json(
            json!({"listenbrainz":setting(db,"scrobble_lb_token")?.is_some_and(|v|!v.is_empty())}),
        ))
    })
    .await
}

async fn set_scrobble(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    static TOKEN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_-]{8,100}$").unwrap());
    admin_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let token = match body.get("listenbrainzToken") {
        Some(Value::Null) => String::new(),
        Some(Value::String(token)) if TOKEN.is_match(token.trim()) => token.trim().to_owned(),
        _ => {
            return Err(ApiError::bad(
                "that does not look like a ListenBrainz token",
            ));
        }
    };
    with_db(state, move |db, _| {
        set_setting(db, "scrobble_lb_token", &token)?;
        Ok(Json(json!({"listenbrainz":!token.is_empty()})))
    })
    .await
}

async fn submit_scrobble(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let id = body["id"].as_i64();
    let Some((token,row))=with_db(state,move|db,_|{
        let Some(token)=setting(db,"scrobble_lb_token")?.filter(|v|!v.is_empty())else{return Ok(None);};
        let visible=crate::catalog::visibility(db,p.profile)?;
        let row=rows(db,&format!("SELECT title,artist,album,duration FROM media m WHERE id=? AND kind='audio' AND missing=0 AND {visible}"),[id])?
            .pop().filter(|row|row["artist"].as_str().is_some_and(|v|!v.is_empty())&&row["duration"].as_f64().is_some_and(|v|v!=0.0))
            .ok_or_else(||ApiError::bad("unknown track, or it has no artist tag"))?;
        Ok(Some((token,row)))
    }).await?else{return Ok(Json(json!({"submitted":false})));};
    let duration = row["duration"].as_f64().unwrap_or(0.0);
    let Some(played) = body["playedSec"]
        .as_f64()
        .filter(|played| duration >= 30.0 && *played >= 240.0_f64.min(duration / 2.0))
    else {
        return Ok(Json(json!({"submitted":false})));
    };
    let now = now_ms() as f64;
    let at = body["startedAt"]
        .as_f64()
        .filter(|at| *at > 1e9 && *at < now + 60_000.0)
        .map_or(now / 1000.0 - played, |at| at / 1000.0);
    let mut track = json!({"artist_name":row["artist"],"track_name":row["title"],"additional_info":{"media_player":"Nerdflix","duration":duration.round()}});
    if row["album"].as_str().is_some_and(|v| !v.is_empty()) {
        track["release_name"] = row["album"].clone();
    }
    let response=CLIENT.post("https://api.listenbrainz.org/1/submit-listens").header("authorization",format!("Token {token}"))
        .json(&json!({"listen_type":"single","payload":[{"listened_at":at.floor(),"track_metadata":track}]}))
        .send().await.map_err(|_|ApiError::upstream("ListenBrainz did not answer"))?;
    if !response.status().is_success() {
        return Err(ApiError::upstream(format!(
            "ListenBrainz {}",
            response.status().as_u16()
        )));
    }
    Ok(Json(json!({"submitted":true})))
}

fn yt_text(node: &Value) -> String {
    node["simpleText"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| {
            node["runs"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|run| run["text"].as_str())
                .collect()
        })
}

async fn youtube(Query(filter): Query<HashMap<String, String>>) -> ApiResult {
    let q: String = filter
        .get("q")
        .map_or("", |q| q.trim())
        .chars()
        .take(200)
        .collect();
    if q.encode_utf16().count() < 2 {
        return Ok(Json(json!([])));
    }
    let response = CLIENT
        .post("https://www.youtube.com/youtubei/v1/search?prettyPrint=false")
        .json(&json!({
            "context":{"client":{"clientName":"WEB","clientVersion":"2.20240726.00.00","hl":"en"}},
            "query":q,"params":"EgIQAQ%3D%3D"
        }))
        .send()
        .await
        .map_err(|_| ApiError::upstream("YouTube did not answer"))?;
    if !response.status().is_success() {
        return Err(ApiError::upstream(format!(
            "YouTube search failed ({})",
            response.status().as_u16()
        )));
    }
    let bytes = crate::network::read(response, 8 << 20)
        .await
        .map_err(ApiError::upstream)?;
    let root: Value = serde_json::from_slice(&bytes)
        .map_err(|_| ApiError::upstream("YouTube returned an invalid response"))?;
    let mut pending = vec![&root];
    let mut seen = HashSet::new();
    let mut videos = Vec::new();
    while let Some(node) = pending.pop() {
        if let Some(id) = node["videoId"].as_str().filter(|id| {
            id.len() == 11
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        }) {
            let title = yt_text(&node["title"]);
            if !title.is_empty() && seen.insert(id) {
                let channel = if node["ownerText"].is_null() {
                    &node["longBylineText"]
                } else {
                    &node["ownerText"]
                };
                let thumb = node["thumbnail"]["thumbnails"]
                    .as_array()
                    .and_then(|v| v.last())
                    .and_then(|t| t["url"].as_str())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("https://i.ytimg.com/vi/{id}/hqdefault.jpg"));
                videos.push(json!({"id":id,"title":title,"channel":yt_text(channel),"duration":yt_text(&node["lengthText"]),"thumb":thumb}));
                if videos.len() == 30 {
                    break;
                }
            }
        }
        match node {
            Value::Object(fields) => pending.extend(fields.values().rev()),
            Value::Array(nodes) => pending.extend(nodes.iter().rev()),
            _ => {}
        }
    }
    Ok(Json(json!(videos)))
}

fn version(text: &str) -> Option<(u32, u32, u32)> {
    let mut parts = text.split('.');
    let version = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    );
    parts.next().is_none().then_some(version)
}

async fn registry() -> Result<Option<String>, String> {
    static NAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$").unwrap());
    let repo = std::env::var("UPDATE_REPO").unwrap_or_else(|_| "OWNER/nerdflix-server".into());
    if !NAME.is_match(&repo) {
        return Err("invalid image repository".into());
    }
    let request = CLIENT
        .get("https://ghcr.io/token")
        .query(&[("scope", format!("repository:{repo}:pull"))])
        .timeout(Duration::from_secs(8));
    let request = if let Some(token) = std::env::var("GHCR_TOKEN")
        .ok()
        .filter(|token| !token.is_empty())
    {
        request.basic_auth("x", Some(token))
    } else {
        request
    };
    let response = request
        .send()
        .await
        .map_err(|_| "registry did not answer")?;
    let bytes = crate::network::read(response, 1 << 20).await?;
    let auth: Value = serde_json::from_slice(&bytes).map_err(|_| "registry refused the token")?;
    let token = auth["token"].as_str().ok_or("registry refused the token")?;
    let tags = CLIENT
        .get(format!("https://ghcr.io/v2/{repo}/tags/list?n=200"))
        .bearer_auth(token)
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|_| "registry did not answer")?;
    if !tags.status().is_success() {
        return Err(format!("registry {}", tags.status().as_u16()));
    }
    let bytes = crate::network::read(tags, 4 << 20).await?;
    let tags: Value =
        serde_json::from_slice(&bytes).map_err(|_| "registry returned invalid tags")?;
    Ok(tags["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|tag| Some((version(tag.as_str()?)?, tag.as_str()?)))
        .max_by_key(|(version, _)| *version)
        .map(|(_, tag)| tag.into()))
}

async fn update(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    let mut cache = state.extras.update.lock().await;
    if let Some((at, value)) = cache
        .as_ref()
        .filter(|(at, _)| at.elapsed() <= Duration::from_secs(3600))
    {
        let _ = at;
        return Ok(Json(value.clone()));
    }
    let current = std::env::var("APP_VERSION").unwrap_or_else(|_| "dev".into());
    let result = match registry().await {
        Ok(latest) => {
            let available = version(&current)
                .zip(latest.as_deref().and_then(version))
                .is_some_and(|(current, latest)| latest > current);
            json!({"current":current,"latest":latest,"available":available,"error":""})
        }
        Err(error) => json!({"current":current,"latest":null,"available":false,"error":error}),
    };
    *cache = Some((Instant::now(), result.clone()));
    Ok(Json(result))
}

fn duplicate_groups(input: Vec<Value>) -> Vec<Value> {
    use crate::scanner::normalize_title;
    let mut buckets = HashMap::<(String, String), Vec<Value>>::new();
    for row in input {
        let key = (
            normalize_title(row["artist"].as_str().unwrap_or("")),
            normalize_title(row["title"].as_str().unwrap_or("")),
        );
        buckets.entry(key).or_default().push(row);
    }
    let duration = |row: &Value| row["duration"].as_f64().unwrap_or(0.0);
    let size = |row: &Value| row["size"].as_i64().unwrap_or(0);
    let bitrate = |row: &Value| {
        if duration(row) > 0.0 {
            size(row) as f64 / duration(row)
        } else {
            0.0
        }
    };
    let mut result = Vec::new();
    for list in buckets.values_mut() {
        list.sort_by(|a, b| duration(a).total_cmp(&duration(b)));
        let mut from = 0;
        while from < list.len() {
            let count = list[from..]
                .iter()
                .take_while(|item| duration(item) - duration(&list[from]) <= 2.0)
                .count()
                .max(1);
            let group = &list[from..from + count];
            if group.len() > 1 {
                let (best, keep) = group
                    .iter()
                    .enumerate()
                    .min_by(|(_, a), (_, b)| {
                        bitrate(b)
                            .total_cmp(&bitrate(a))
                            .then_with(|| size(b).cmp(&size(a)))
                            .then_with(|| a["id"].as_i64().cmp(&b["id"].as_i64()))
                    })
                    .unwrap();
                let extras: Vec<_> = group
                    .iter()
                    .enumerate()
                    .filter_map(|(index, row)| (index != best).then_some(row))
                    .collect();
                result.push(json!({"keep":keep,"extras":extras}));
            }
            from += count;
        }
    }
    result.sort_by_key(|group| normalize_title(group["keep"]["title"].as_str().unwrap_or("")));
    result
}

async fn duplicates(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    with_db(state,|db,_|Ok(Json(json!(duplicate_groups(rows(db,
        "SELECT id,title,artist,duration,size,path FROM media WHERE kind='audio' AND missing=0 AND duration IS NOT NULL",[])?))))).await
}

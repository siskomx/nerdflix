use std::time::Duration;

use axum::{
    Extension, Json,
    extract::{Path, State},
    http::Method,
    routing::{delete, get, post},
};
use hmac::{Hmac, Mac};
use rusqlite::params;
use serde_json::{Value, json};
use sha2::Sha256;

use crate::{
    account::admin_only,
    auth::Principal,
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
    network,
};

const EVENTS: &[&str] = &["item.added", "playback.start", "playback.stop"];

pub fn routes(api: &mut Api) {
    api.route("/webhooks", Method::GET, Access::Profile, get(list));
    api.route("/webhooks", Method::POST, Access::Adults, post(add));
    api.route(
        "/webhooks/{id}",
        Method::DELETE,
        Access::Adults,
        delete(remove),
    );
}

async fn list(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    with_db(state, |db, _| {
        Ok(Json(json!(rows(
            db,
            "SELECT id,url,events,last_status FROM webhooks ORDER BY id",
            []
        )?)))
    })
    .await
}

async fn add(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let url = network::http_url(body["url"].as_str().unwrap_or("")).map_err(|error| {
        ApiError::bad(match error {
            "only http(s) URLs" => "url must be http or https",
            "address not allowed" => {
                "url must point to a public host (local and LAN addresses are not allowed)"
            }
            _ => "url must be a full http(s) address",
        })
    })?;
    if !network::host_is_public(&url) {
        return Err(ApiError::bad(
            "url must point to a public host (local and LAN addresses are not allowed)",
        ));
    }
    let events = body
        .get("events")
        .map_or_else(
            || Some(EVENTS.to_vec()),
            |events| {
                let events = events.as_array()?;
                if events.is_empty() {
                    return None;
                }
                events
                    .iter()
                    .map(|event| event.as_str().filter(|event| EVENTS.contains(event)))
                    .collect()
            },
        )
        .ok_or_else(|| ApiError::bad(format!("events must be a list of: {}", EVENTS.join(", "))))?
        .join(",");
    with_db(state, move |db, _| {
        let secret = hex::encode(rand::random::<[u8; 24]>());
        let id = db
            .prepare("INSERT INTO webhooks (url,events,secret) VALUES (?,?,?)")?
            .insert(params![url.as_str(), events, secret])?;
        Ok(Json(json!({"id":id,"secret":secret})))
    })
    .await
}

async fn remove(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    admin_only(p)?;
    with_db(state, move |db, _| {
        if db.execute("DELETE FROM webhooks WHERE id=?", [id])? == 0 {
            return Err(ApiError::missing());
        }
        Ok(ok())
    })
    .await
}

async fn deliver(row: &Value, event: &str, body: String) -> String {
    let Ok(url) = network::http_url(row["url"].as_str().unwrap_or("")) else {
        return "bad URL".into();
    };
    let timeout = Duration::from_secs(5);
    let Ok(client) = network::client_for(&url, None, timeout).await else {
        return "address not allowed".into();
    };
    let mut hash = Hmac::<Sha256>::new_from_slice(row["secret"].as_str().unwrap_or("").as_bytes())
        .expect("HMAC accepts any key length");
    hash.update(body.as_bytes());
    let signature = hex::encode(hash.finalize().into_bytes());
    match client
        .post(url)
        .timeout(timeout)
        .header("content-type", "application/json")
        .header("user-agent", "Nerdflix-Webhook")
        .header("x-hmp-event", event)
        .header("x-hmp-signature", signature)
        .body(body)
        .send()
        .await
    {
        Ok(response) => response.status().as_u16().to_string(),
        Err(error) if error.is_timeout() => "timed out".into(),
        Err(_) => "request failed".into(),
    }
}

pub fn emit(state: Shared, event: &'static str, data: Value) {
    tokio::spawn(async move {
        let Ok(targets) = with_db(state.clone(), |db, _| {
            Ok(rows(db, "SELECT id,url,events,secret FROM webhooks", [])?)
        })
        .await
        else {
            return;
        };
        let body=json!({"event":event,"time":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true),"data":data}).to_string();
        let mut deliveries = tokio::task::JoinSet::new();
        for row in targets.into_iter().filter(|row| {
            row["events"]
                .as_str()
                .is_some_and(|events| events.split(',').any(|kind| kind == event))
        }) {
            let body = body.clone();
            let state = state.clone();
            deliveries.spawn(async move {
                let status = deliver(&row, event, body).await;
                let id = row["id"].as_i64();
                let secret = row["secret"].as_str().map(str::to_owned);
                let _ = with_db(state, move |db, _| {
                    db.execute(
                        "UPDATE webhooks SET last_status=? WHERE id=? AND secret=?",
                        params![status, id, secret],
                    )?;
                    Ok(())
                })
                .await;
            });
            if deliveries.len() >= 8 {
                let _ = deliveries.join_next().await;
            }
        }
        while deliveries.join_next().await.is_some() {}
    });
}

pub async fn expired(state: &Shared) {
    for (media, profile, title, seconds) in state.playback.take_stopped() {
        emit(
            state.clone(),
            "playback.stop",
            json!({"mediaId":media,"title":title,"profile":profile,"seconds":seconds}),
        );
    }
}

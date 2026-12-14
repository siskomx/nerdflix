use std::{future::Future, time::Duration};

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
    match delivery_request(
        &client,
        url,
        row["secret"].as_str().unwrap_or(""),
        event,
        body,
    )
    .timeout(timeout)
    .send()
    .await
    {
        Ok(response) => response.status().as_u16().to_string(),
        Err(error) if error.is_timeout() => "timed out".into(),
        Err(_) => "request failed".into(),
    }
}

fn delivery_request(
    client: &reqwest::Client,
    url: reqwest::Url,
    secret: &str,
    event: &str,
    body: String,
) -> reqwest::RequestBuilder {
    let mut hash =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    hash.update(body.as_bytes());
    client
        .post(url)
        .header("content-type", "application/json")
        .header("user-agent", "Nerdflix-Webhook")
        .header("x-hmp-event", event)
        .header("x-hmp-signature", hex::encode(hash.finalize().into_bytes()))
        .body(body)
}

pub fn emit(state: Shared, event: &'static str, data: Value) {
    if !state.capabilities.platform_helpers {
        return;
    }
    tokio::spawn(dispatch(
        state,
        event,
        data,
        |row, event, body| async move { deliver(&row, event, body).await },
    ));
}

async fn dispatch<F>(
    state: Shared,
    event: &'static str,
    data: Value,
    send: impl Fn(Value, &'static str, String) -> F + Send,
) where
    F: Future<Output = String> + Send + 'static,
{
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
        let id = row["id"].as_i64();
        let secret = row["secret"].as_str().map(str::to_owned);
        let delivery = send(row, event, body.clone());
        let state = state.clone();
        deliveries.spawn(async move {
            let status = delivery.await;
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
}

fn stopped_events(state: &Shared) -> impl Iterator<Item = Value> {
    state.playback.take_stopped().into_iter().map(|(media, profile, title, seconds)| {
        json!({"mediaId":media,"title":title,"profile":profile,"seconds":seconds})
    })
}

pub async fn expired(state: &Shared) {
    for data in stopped_events(state) {
        emit(state.clone(), "playback.stop", data);
    }
}

#[cfg(test)]
mod tests {
    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use tempfile::TempDir;
    use tower::ServiceExt;

    use super::*;

    #[tokio::test(start_paused = true)]
    async fn playback_expiry_creates_one_signed_delivery_per_subscribed_hook() {
        let work = TempDir::new().unwrap();
        let state = crate::tests::app_state(&work);
        let router = crate::http::router(state.clone(), work.path().join("web"));
        state
            .db
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO webhooks (url, events, secret) VALUES
                ('https://receiver.example/ok', 'playback.stop', 'stop-key'),
                ('https://receiver.example/skip', 'item.added', 'skip-key'),
                ('https://receiver.example/fail', 'item.added,playback.stop', 'other-key');",
            )
            .unwrap();
        let request = |method, path, body: &'static str| {
            let mut request = Request::builder()
                .method(method)
                .uri(path)
                .header("authorization", "Bearer test-admin");
            if !body.is_empty() {
                request = request.header("content-type", "application/json");
            }
            router
                .clone()
                .oneshot(request.body(Body::from(body)).unwrap())
        };

        assert_eq!(
            request(Method::POST, "/api/media/1/playback", "")
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        tokio::time::advance(Duration::from_secs(90)).await;
        assert_eq!(
            request(
                Method::PUT,
                "/api/v1/media/1/progress",
                r#"{"pos":25,"duration":100}"#
            )
            .await
            .unwrap()
            .status(),
            StatusCode::OK
        );
        tokio::time::advance(Duration::from_secs(90)).await;
        assert_eq!(
            stopped_events(&state).count(),
            0,
            "progress refreshed the activity"
        );
        tokio::time::advance(Duration::from_secs(31)).await;

        let stops: Vec<_> = stopped_events(&state).collect();
        assert_eq!(stops.len(), 1);
        let stop = stops.into_iter().next().unwrap();
        assert_eq!(stop["mediaId"], 1);
        assert_eq!(stop["title"], "The Fixture");
        assert_eq!(stop["profile"], 1);
        assert!(stop["seconds"].as_i64().unwrap() >= 0);
        assert_eq!(
            stopped_events(&state).count(),
            0,
            "a drained stop is not emitted twice"
        );

        let client = reqwest::Client::new();
        dispatch(
            state.clone(),
            "playback.stop",
            stop.clone(),
            |row, event, body| {
                let url = reqwest::Url::parse(row["url"].as_str().unwrap()).unwrap();
                let (status, secret) = match url.path() {
                    "/ok" => ("204", "stop-key"),
                    "/fail" => ("503", "other-key"),
                    other => panic!("unexpected webhook destination {other}"),
                };
                let request =
                    delivery_request(&client, url, row["secret"].as_str().unwrap(), event, body)
                        .build()
                        .unwrap();
                assert_eq!(request.method(), reqwest::Method::POST);
                assert_eq!(request.headers()["content-type"], "application/json");
                assert_eq!(request.headers()["user-agent"], "Nerdflix-Webhook");
                assert_eq!(request.headers()["x-hmp-event"], "playback.stop");
                let raw = request.body().unwrap().as_bytes().unwrap();
                let payload: Value = serde_json::from_slice(raw).unwrap();
                assert_eq!(payload["data"], stop);
                assert_eq!(payload["event"], "playback.stop");
                chrono::DateTime::parse_from_rfc3339(payload["time"].as_str().unwrap()).unwrap();
                let mut verifier = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
                verifier.update(raw);
                let signature =
                    hex::decode(request.headers()["x-hmp-signature"].as_bytes()).unwrap();
                verifier.verify_slice(&signature).unwrap();
                std::future::ready(status.to_owned())
            },
        )
        .await;

        let connection = state.db.lock().unwrap();
        let statuses = rows(
            &connection,
            "SELECT last_status FROM webhooks ORDER BY id",
            [],
        )
        .unwrap();
        assert_eq!(
            statuses,
            vec![
                json!({"last_status":"204"}),
                json!({"last_status":null}),
                json!({"last_status":"503"})
            ]
        );
    }

    #[tokio::test]
    async fn delivery_rejects_a_local_destination_before_sending() {
        let hook = json!({"url":"http://127.0.0.1:1/fixture", "secret":"unused"});
        assert_eq!(
            deliver(&hook, "playback.stop", "{}".to_owned()).await,
            "address not allowed"
        );
    }
}

use std::{
    collections::{HashMap, VecDeque},
    io,
    net::{IpAddr, SocketAddr},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Extension, Json,
    body::{Body, to_bytes},
    extract::{ConnectInfo, OriginalUri, Path, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use nerdflix_client::AgentJob;
use regex::Regex;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::sync::{oneshot, watch};

use crate::{
    account::admin_only,
    auth::{Principal, now_ms, sha, token},
    db::{rows, set_setting, setting},
    http::{Access, Api, ApiError, ApiResult, Limit, Shared, bearer, client_ip, ok, with_db},
};

static PATH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(hdhr|fs)/[a-zA-Z0-9_.~%!$&'()*+,;=:@/-]*$").unwrap());
static RANGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^bytes=[0-9]*-[0-9]*$").unwrap());
const ONLINE: Duration = Duration::from_secs(45);

#[derive(Default)]
struct Queues {
    work: HashMap<i64, VecDeque<AgentJob>>,
    waiting: HashMap<i64, oneshot::Sender<AgentJob>>,
    replies: HashMap<String, (i64, oneshot::Sender<Response>)>,
    seen: HashMap<i64, Instant>,
}

#[derive(Default)]
pub struct Hub {
    queues: Mutex<Queues>,
    stopping: watch::Sender<bool>,
}

impl Hub {
    pub fn shutdown(&self) {
        let mut queues = self.queues.lock().unwrap();
        self.stopping.send_replace(true);
        *queues = Queues::default();
    }

    fn online(&self, id: i64) -> bool {
        self.queues
            .lock()
            .unwrap()
            .seen
            .get(&id)
            .is_some_and(|seen| seen.elapsed() < ONLINE)
    }

    async fn poll(&self, id: i64) -> Option<AgentJob> {
        let wait = {
            let mut queue = self.queues.lock().unwrap();
            if *self.stopping.borrow() {
                return None;
            }
            queue.seen.insert(id, Instant::now());
            if let Some(job) = queue.work.get_mut(&id).and_then(VecDeque::pop_front) {
                return Some(job);
            }
            let (send, wait) = oneshot::channel();
            queue.waiting.insert(id, send);
            wait
        };
        tokio::time::timeout(Duration::from_secs(25), wait)
            .await
            .ok()?
            .ok()
    }

    async fn request(
        &self,
        id: i64,
        path: String,
        method: Method,
        range: Option<String>,
    ) -> ApiResult<Response> {
        let key = hex::encode(rand::random::<[u8; 12]>());
        let wait = {
            let mut queue = self.queues.lock().unwrap();
            if *self.stopping.borrow() {
                return Err(ApiError::upstream("the sharing request was interrupted"));
            }
            if queue
                .seen
                .get(&id)
                .is_none_or(|seen| seen.elapsed() >= ONLINE)
            {
                return Err(ApiError::upstream("the sharing app is offline"));
            }
            if queue.replies.len() >= 500
                || queue
                    .replies
                    .values()
                    .filter(|(agent, _)| *agent == id)
                    .count()
                    >= 32
            {
                return Err(ApiError::upstream("the sharing app is busy"));
            }
            let job = AgentJob {
                id: key.clone(),
                path,
                method: method.to_string(),
                range,
            };
            let (send, wait) = oneshot::channel();
            queue.replies.insert(key.clone(), (id, send));
            if let Some(waiting) = queue.waiting.remove(&id) {
                if let Err(job) = waiting.send(job) {
                    queue.work.entry(id).or_default().push_back(job);
                }
            } else {
                queue.work.entry(id).or_default().push_back(job);
            }
            wait
        };
        struct Cleanup<'a> {
            hub: &'a Hub,
            key: String,
            agent: i64,
        }
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let mut queue = self.hub.queues.lock().unwrap();
                queue.replies.remove(&self.key);
                if let Some(work) = queue.work.get_mut(&self.agent) {
                    work.retain(|job| job.id != self.key);
                }
            }
        }
        let _cleanup = Cleanup {
            hub: self,
            key,
            agent: id,
        };
        tokio::time::timeout(Duration::from_secs(15), wait)
            .await
            .ok()
            .and_then(Result::ok)
            .ok_or_else(|| ApiError::upstream("the sharing app did not answer"))
    }

    fn answer(&self, id: i64, key: &str, response: Response) -> bool {
        let mut queue = self.queues.lock().unwrap();
        if queue.replies.get(key).is_none_or(|(owner, _)| *owner != id) {
            return false;
        }
        queue
            .replies
            .remove(key)
            .is_some_and(|(_, send)| send.send(response).is_ok())
    }

    fn remove(&self, id: i64) {
        let mut queue = self.queues.lock().unwrap();
        queue.seen.remove(&id);
        queue.waiting.remove(&id);
        queue.work.remove(&id);
        queue.replies.retain(|_, (agent, _)| *agent != id);
    }
}

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile, Public};
    api.route("/agent/poll", Method::GET, Public, get(poll));
    api.route("/agent/jobs/{id}", Method::POST, Public, post(answer));
    api.route("/agents/pair/start", Method::POST, Public, post(pair_start));
    api.route(
        "/agents/pair/approve",
        Method::POST,
        Adults,
        post(pair_approve),
    );
    api.route("/agents", Method::GET, Profile, get(agents));
    api.route("/agents", Method::POST, Adults, post(create));
    api.route("/agents/{id}", Method::DELETE, Adults, delete(remove));
    api.route("/agents/rotate-key", Method::POST, Adults, post(rotate));
    api.route(
        "/agents/{id}/hdhomerun",
        Method::POST,
        Adults,
        post(hdhomerun),
    );
    api.route("/agents/{id}/folders", Method::GET, Profile, get(folders));
    api.route(
        "/agents/{id}/folders",
        Method::POST,
        Adults,
        post(add_folder),
    );
}

async fn agent(state: Shared, ip: IpAddr, headers: &HeaderMap, mark_seen: bool) -> ApiResult<i64> {
    if state.limits.lock().unwrap().blocked(Limit::BadAuth, ip) {
        return Err(ApiError::rate("too many requests, slow down"));
    }
    let token = bearer(headers).to_owned();
    let hash = hex::encode(sha(&token));
    let id = with_db(state.clone(), move |db, _| {
        let id: Option<i64> = db
            .query_row("SELECT id FROM agents WHERE token_hash=?", [hash], |r| {
                r.get(0)
            })
            .optional()?;
        if let Some(id) = id.filter(|_| mark_seen) {
            db.execute(
                "UPDATE agents SET last_seen=? WHERE id=?",
                params![now_ms(), id],
            )?;
        }
        Ok(id)
    })
    .await?;
    if let Some(id) = id {
        Ok(id)
    } else {
        state.limits.lock().unwrap().hit(Limit::BadAuth, ip);
        Err(ApiError::unauthorized())
    }
}

async fn poll(
    State(state): State<Shared>,
    Extension(ip): Extension<IpAddr>,
    method: Method,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let head = method == Method::HEAD;
    let id = agent(state.clone(), ip, &headers, !head).await?;
    // A HEAD probe must not take a job or replace the waiting GET poll.
    if head {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    Ok(state.agents.poll(id).await.map_or_else(
        || StatusCode::NO_CONTENT.into_response(),
        |job| Json(job).into_response(),
    ))
}

async fn answer(
    State(state): State<Shared>,
    Extension(ip): Extension<IpAddr>,
    Path(key): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult<Response> {
    let id = agent(state.clone(), ip, &headers, true).await?;
    let status = headers
        .get("x-status")
        .and_then(|value| value.to_str().ok()?.parse::<u16>().ok())
        .and_then(|code| StatusCode::from_u16(code).ok())
        .filter(|code| code.as_u16() >= 200 && code.as_u16() <= 599)
        .unwrap_or(StatusCode::OK);
    let ct = headers
        .get("x-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream");
    let ct = ct.split(';').next().unwrap_or("").trim();
    let ct = if matches!(
        ct,
        "application/json"
            | "text/html"
            | "video/mp2t"
            | "video/mp4"
            | "application/vnd.apple.mpegurl"
            | "text/plain"
    ) {
        ct
    } else {
        "application/octet-stream"
    };
    let meta = headers
        .get("x-meta")
        .and_then(|m| serde_json::from_slice::<Value>(m.as_bytes()).ok())
        .unwrap_or(Value::Null);
    let mut reply = Response::builder()
        .status(status)
        .header("content-type", ct)
        .header("accept-ranges", "bytes");
    if let Some(length) = meta["length"]
        .as_u64()
        .filter(|length| *length < (1_u64 << 53))
    {
        reply = reply.header("content-length", length);
    }
    for (key, name, limit) in [
        ("range", "content-range", 80),
        ("modified", "last-modified", 40),
    ] {
        if let Some(value) = meta[key]
            .as_str()
            .filter(|value| value.len() <= limit)
            .and_then(|value| HeaderValue::from_str(value).ok())
        {
            reply = reply.header(name, value);
        }
    }
    let (finished, done) = oneshot::channel::<()>();
    let mut stopping = state.agents.stopping.subscribe();
    let stream = async_stream::stream! {
        let _finished = finished;
        let mut body = body;
        use axum::body::HttpBody;
        loop {
            let frame = tokio::select! {
                biased;
                _ = async { let _ = stopping.wait_for(|stopping| *stopping).await; } => {
                    yield Err(axum::Error::new(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "server shutdown interrupted the sharing upload",
                    )));
                    break;
                }
                frame = std::future::poll_fn(|cx| std::pin::Pin::new(&mut body).poll_frame(cx)) => frame,
            };
            let Some(frame) = frame else { break; };
            match frame {
                Ok(frame)=>{if let Ok(data)=frame.into_data(){yield Ok(data);}},
                Err(err)=>{yield Err(err);break;},
            }
        }
    };
    let reply = reply
        .body(Body::from_stream(stream))
        .map_err(ApiError::internal)?;
    if !state.agents.answer(id, &key, reply) {
        return Ok((StatusCode::GONE, Json(json!({"error":"no such request"}))).into_response());
    }
    let _ = done.await;
    if *state.agents.stopping.borrow() {
        return Err(ApiError::upstream("the sharing upload was interrupted"));
    }
    Ok(ok().into_response())
}

pub async fn relay(
    State(state): State<Shared>,
    Path((key, id, _)): Path<(String, i64, String)>,
    req: Request,
) -> ApiResult<Response> {
    if req
        .extensions()
        .get::<crate::direct::ConnectionClass>()
        .is_some()
    {
        return Err(ApiError::missing());
    }
    let local = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .is_some_and(|info| match info.0.ip() {
            IpAddr::V4(address) => address.is_loopback(),
            IpAddr::V6(address) => {
                address.is_loopback()
                    || address
                        .to_ipv4_mapped()
                        .is_some_and(|address| address.is_loopback())
            }
        });
    if !local
        || [
            "x-forwarded-for",
            "cf-connecting-ip",
            "cf-ray",
            "forwarded",
            "x-real-ip",
        ]
        .iter()
        .any(|header| req.headers().contains_key(*header))
    {
        return Err(ApiError::missing());
    }
    let ip = client_ip(&req, &state);
    if state.limits.lock().unwrap().blocked(Limit::BadAuth, ip) {
        return Err(ApiError::rate("too many requests, slow down"));
    }
    let authorized = with_db(state.clone(), move |db, _| {
        Ok(setting(db, "agent_relay_key")?
            .is_some_and(|saved| bool::from(sha(&saved).ct_eq(&sha(&key)))))
    })
    .await?;
    if !authorized {
        state.limits.lock().unwrap().hit(Limit::BadAuth, ip);
        return Err(ApiError::missing());
    }
    let uri = req
        .extensions()
        .get::<OriginalUri>()
        .map_or(req.uri(), |uri| &uri.0);
    let raw = uri.path().splitn(5, '/').nth(4).unwrap_or("");
    let safe = percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .ok()
        .is_some_and(|plain| {
            !plain.contains(['\\', '\0']) && !plain.split('/').any(|part| part == "..")
        });
    if !safe || !PATH.is_match(raw) {
        return Err(ApiError::bad("bad path"));
    }
    let range = req
        .headers()
        .get("range")
        .and_then(|v| v.to_str().ok())
        .filter(|range| RANGE.is_match(range))
        .map(str::to_owned);
    let method = req.method().clone();
    let mut reply = state
        .agents
        .request(id, format!("/{raw}"), method.clone(), range)
        .await?;
    reply.headers_mut().insert(
        "content-security-policy",
        HeaderValue::from_static("sandbox; default-src 'none'"),
    );
    if method == Method::HEAD {
        *reply.body_mut() = Body::empty();
    }
    Ok(reply)
}

async fn agents(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    with_db(state, move |db, state| {
        let mut agents = rows(
            db,
            "SELECT id,name,created,last_seen lastSeen FROM agents ORDER BY id",
            [],
        )?;
        for agent in &mut agents {
            agent["online"] = json!(state.agents.online(agent["id"].as_i64().unwrap()));
        }
        Ok(Json(json!(agents)))
    })
    .await
}

/// A desktop app asks to share folders: it shows the six digits, an admin types them in to approve.
async fn pair_start(State(state): State<Shared>, body: Option<Json<Value>>) -> ApiResult {
    let name = body.map_or(Value::Null, |Json(body)| body)["name"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    state
        .auth
        .start_pairing(&name, true)
        .map(|pair| Json(json!(pair)))
        .ok_or_else(|| ApiError::rate("too many pending pairings"))
}

async fn pair_approve(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(p)?;
    let code = body.map_or(Value::Null, |Json(body)| body)["code"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_owned();
    if !nerdflix_library_core::client_actions::valid_pair_code(&code) {
        return Err(ApiError::bad("Enter the six digits shown on the other PC."));
    }
    with_db(state, move |db, state| {
        let name = state
            .auth
            .approve_sharing(db, &code)?
            .ok_or_else(|| ApiError::not_found("unknown or expired code"))?;
        Ok(Json(json!({ "name": name })))
    })
    .await
}

async fn create(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let name: String = body["name"]
        .as_str()
        .unwrap_or("")
        .trim()
        .chars()
        .take(60)
        .collect();
    if name.is_empty() {
        return Err(ApiError::bad("name required"));
    }
    with_db(state, move |db, _| {
        let token = format!("hmpa_{}", token::<32>());
        let id = db
            .prepare("INSERT INTO agents (name,token_hash,created) VALUES (?,?,?)")?
            .insert(params![name, hex::encode(sha(&token)), now_ms()])?;
        Ok(Json(json!({"id":id,"token":token})))
    })
    .await
}

async fn remove(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    admin_only(p)?;
    crate::remotes::remove_agent_remotes(&state, id).await?;
    with_db(state, move |db, state| {
        let tx = db.transaction()?;
        if tx.execute("DELETE FROM agents WHERE id=?", [id])? == 0 {
            return Err(ApiError::missing());
        }
        tx.execute(
            "DELETE FROM live_sources WHERE url LIKE ?",
            [format!("%/agent-relay/%/{id}/%")],
        )?;
        tx.commit()?;
        state.agents.remove(id);
        Ok(ok())
    })
    .await
}

async fn rotate(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    let changed = with_db(state.clone(), |db, state| {
        let tx = db.transaction()?;
        let old = setting(&tx, "agent_relay_key")?.unwrap_or_default();
        let fresh = hex::encode(rand::random::<[u8; 32]>());
        tx.execute(
            "UPDATE live_sources SET url=replace(url,?,?) WHERE instr(url,?)>0",
            params![
                format!("/agent-relay/{old}/"),
                format!("/agent-relay/{fresh}/"),
                format!("/agent-relay/{old}/")
            ],
        )?;
        set_setting(&tx, "agent_relay_key", &fresh)?;
        let changed = crate::remotes::rotate_agent_urls(
            &tx,
            &state.data_dir,
            &format!("/agent-relay/{old}/"),
            &format!("/agent-relay/{fresh}/"),
        )?;
        tx.commit()?;
        Ok(changed)
    })
    .await?;
    crate::remotes::remount(state, changed);
    Ok(ok())
}

async fn hdhomerun(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    admin_only(p)?;
    let src = with_db(state.clone(), move |db, state| {
        let name: String = db
            .query_row("SELECT name FROM agents WHERE id=?", [id], |r| r.get(0))
            .optional()?
            .ok_or_else(ApiError::missing)?;
        let key = setting(db, "agent_relay_key")?.unwrap_or_default();
        let url = format!(
            "http://127.0.0.1:{}/agent-relay/{key}/{id}/hdhr",
            state.port
        );
        Ok(db
            .prepare("INSERT INTO live_sources (type,name,url) VALUES ('hdhomerun',?,?)")?
            .insert(params![format!("{name} (HDHomeRun)"), url])?)
    })
    .await?;
    match crate::live::refresh_source(state.clone(), src).await {
        Ok(Json(mut out)) => {
            out["source"] = json!(src);
            Ok(Json(out))
        }
        Err(error) => {
            with_db(state, move |db, _| {
                db.execute("DELETE FROM live_sources WHERE id=?", [src])?;
                Ok(())
            })
            .await?;
            Err(error)
        }
    }
}

async fn folders(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    admin_only(p)?;
    let response = state
        .agents
        .request(id, "/fs/index.json".into(), Method::GET, None)
        .await?;
    let bytes = to_bytes(response.into_body(), 1 << 20)
        .await
        .map_err(|_| ApiError::upstream("invalid folder list"))?;
    let names: Value =
        serde_json::from_slice(&bytes).map_err(|_| ApiError::upstream("invalid folder list"))?;
    Ok(Json(
        json!({"folders":names.as_array().into_iter().flatten().filter_map(Value::as_str).take(50).collect::<Vec<_>>()}),
    ))
}

async fn add_folder(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult<Response> {
    admin_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let folder = body["folder"].as_str().unwrap_or("");
    crate::remotes::add_agent_folder(&state, id, folder, body["categoryId"].as_i64()).await
}

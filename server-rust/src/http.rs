use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    body::{Body, HttpBody},
    extract::{ConnectInfo, MatchedPath, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::MethodRouter,
};
use rusqlite::Connection;
use serde_json::{Map, Value, json};
use tokio_util::io::ReaderStream;
use tower_http::{
    CompressionLevel,
    compression::{
        CompressionLayer,
        predicate::{Predicate, SizeAbove},
    },
};

use crate::{
    account,
    auth::{Auth, Role},
    catalog, playback,
};

pub type Shared = Arc<AppState>;
pub type ApiResult<T = Json<Value>> = Result<T, ApiError>;

pub struct AppState {
    pub db: Mutex<Connection>,
    pub(crate) db_work: Arc<tokio::sync::RwLock<()>>,
    pub(crate) db_closing: AtomicBool,
    pub auth: Auth,
    pub host_id: String,
    pub storage: Option<Arc<dyn crate::StorageProvider>>,
    pub webdav: Mutex<HashMap<String, crate::host_webdav::WebDav>>,
    pub receivers: crate::connect::Receivers,
    pub tv_open: crate::profile_preferences::TvOpen,
    pub vpn: crate::vpn::Vpn,
    pub(crate) live_health: crate::live::HealthScans,
    /// Set while air dates are being fetched.
    pub(crate) air_dates: AtomicBool,
    pub(crate) screen: crate::screen_time::Clock,
    pub(crate) together: crate::together::Rooms,
    pub(crate) saves: crate::addons::Saves,
    pub capabilities: crate::HostCapabilities,
    pub media_root: String,
    pub recording_dir: Option<PathBuf>,
    pub local_device_id: Option<i64>,
    pub data_dir: PathBuf,
    pub scan_lock: tokio::sync::Mutex<()>,
    pub scans: crate::scanner::Scans,
    pub metadata_lock: tokio::sync::Mutex<()>,
    pub recorder: crate::recordings::Recorder,
    pub extras: crate::extras::Runtime,
    pub assets: crate::assets::Builder,
    pub agents: crate::agents::Hub,
    pub mounts: crate::remotes::Mounts,
    pub remote: crate::remote_access::Runtime,
    pub direct: crate::direct::Runtime,
    pub rip: crate::ripping::Rip,
    pub playback: playback::Playback,
    pub public_url: Option<String>,
    pub port: u16,
    pub trust_proxy: bool,
    pub limits: Mutex<Limits>,
    // Close SQLite before releasing the host lock. Blocking database jobs hold
    // a copy of Shared and can finish after the HTTP listener has stopped.
    pub(crate) _database_lock: Option<std::fs::File>,
}

impl AppState {
    pub fn lan_url(&self) -> String {
        self.public_url
            .clone()
            .unwrap_or_else(|| format!("http://{}:{}", lan_ip(), self.port))
    }
}

fn lan_ip() -> Ipv4Addr {
    private_lan_addresses()
        .into_iter()
        .next()
        .unwrap_or(Ipv4Addr::LOCALHOST)
}

/// Tailscale hands out addresses from the carrier-grade NAT range: first octet 100, second 64 to 127.
pub fn is_tailnet(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 100 && (64..128).contains(&b)
}

/// Addresses a hosting app may share on: the home network or a tailnet. Both are authenticated paths.
pub fn is_home_network(ip: Ipv4Addr) -> bool {
    ip.is_private() || is_tailnet(ip)
}

/// Private LAN addresses first, then this PC's tailnet addresses, for the host picker.
pub fn host_addresses() -> Vec<Ipv4Addr> {
    let mut addresses = private_lan_addresses();
    for interface in if_addrs::get_if_addrs().unwrap_or_default() {
        if let IpAddr::V4(address) = interface.ip()
            && is_tailnet(address)
            && !addresses.contains(&address)
        {
            addresses.push(address);
        }
    }
    addresses
}

/// Use the same interface order for the host picker and LAN advertisements.
pub fn private_lan_addresses() -> Vec<Ipv4Addr> {
    let mut addresses = Vec::new();
    for interface in if_addrs::get_if_addrs().unwrap_or_default() {
        let name = interface.name.to_ascii_lowercase();
        if [
            "vethernet",
            "wsl",
            "docker",
            "virtualbox",
            "vmware",
            "hyper-v",
            "tailscale",
            "loopback",
            "vboxnet",
            "br-",
            "veth",
        ]
        .iter()
        .any(|part| name.contains(part))
        {
            continue;
        }
        let IpAddr::V4(address) = interface.ip() else {
            continue;
        };
        if address.is_private() && !addresses.contains(&address) {
            addresses.push(address);
        }
    }
    addresses.sort_by_key(|addr| match addr.octets()[0] {
        192 => 0,
        10 => 1,
        _ => 2,
    });
    addresses
}

pub async fn with_db<T: Send + 'static>(
    state: Shared,
    f: impl FnOnce(&mut Connection, &AppState) -> ApiResult<T> + Send + 'static,
) -> ApiResult<T> {
    let work = state.db_work.clone().read_owned().await;
    if state.db_closing.load(Ordering::Acquire) {
        return Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            Some("the server is stopping".into()),
        ));
    }
    tokio::task::spawn_blocking(move || {
        let _work = work;
        let mut db = state.db.lock().map_err(ApiError::internal)?;
        f(&mut db, &state)
    })
    .await
    .map_err(ApiError::internal)?
}

#[derive(Clone, Debug)]
pub struct ApiError(StatusCode, Option<String>);

impl ApiError {
    pub fn bad(message: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, Some(message.into()))
    }
    pub fn unauthorized() -> Self {
        Self(StatusCode::UNAUTHORIZED, Some("unauthorized".into()))
    }
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self(StatusCode::FORBIDDEN, Some(message.into()))
    }
    pub fn conflict(message: impl Into<String>) -> Self {
        Self(StatusCode::CONFLICT, Some(message.into()))
    }
    pub fn gone(message: impl Into<String>) -> Self {
        Self(StatusCode::GONE, Some(message.into()))
    }
    pub fn missing() -> Self {
        Self(StatusCode::NOT_FOUND, None)
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        Self(StatusCode::NOT_FOUND, Some(message.into()))
    }
    pub fn rate(message: impl Into<String>) -> Self {
        Self(StatusCode::TOO_MANY_REQUESTS, Some(message.into()))
    }

    pub fn upstream(message: impl Into<String>) -> Self {
        Self(StatusCode::BAD_GATEWAY, Some(message.into()))
    }
    pub fn message(&self) -> &str {
        self.1.as_deref().unwrap_or("")
    }
    pub fn internal(error: impl std::fmt::Display) -> Self {
        eprintln!("Nerdflix request failed: {error}");
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            Some("internal server error".into()),
        )
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(error: rusqlite::Error) -> Self {
        Self::internal(error)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        match self.1 {
            Some(error) => (self.0, Json(json!({ "error": error }))).into_response(),
            None => self.0.into_response(),
        }
    }
}

pub fn ok() -> Json<Value> {
    Json(json!({ "ok": true }))
}

/// Each piece is a separate disk read. The 4 KB default needs thousands a second for a film.
pub fn file_stream<R: tokio::io::AsyncRead>(reader: R) -> ReaderStream<R> {
    ReaderStream::with_capacity(reader, 256 * 1024)
}

pub async fn local_file(path: &std::path::Path, kind: &str) -> ApiResult<Response> {
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|_| ApiError::missing())?;
    let metadata = file.metadata().await.map_err(|_| ApiError::missing())?;
    if !metadata.is_file() {
        return Err(ApiError::missing());
    }
    Response::builder()
        .header("content-type", kind)
        .header("content-length", metadata.len())
        .body(Body::from_stream(file_stream(file)))
        .map_err(ApiError::internal)
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum Limit {
    BadAuth,
    PairStart,
    PairPoll,
    Invite,
    Pin,
}

impl Limit {
    fn max(self) -> u16 {
        match self {
            Self::BadAuth => 30,
            Self::PairStart | Self::Invite => 10,
            Self::PairPoll => 90,
            Self::Pin => 5,
        }
    }
}

#[derive(Default)]
pub struct Limits(HashMap<(Limit, IpAddr), (u16, Instant)>);

impl Limits {
    pub fn hit(&mut self, limit: Limit, ip: IpAddr) -> bool {
        let now = Instant::now();
        if self.0.len() >= 10_000 {
            self.0.retain(|_, (_, expires)| *expires > now);
        }
        if self.0.len() >= 10_000 && !self.0.contains_key(&(limit, ip)) {
            return false;
        }
        let entry = self.0.entry((limit, ip)).or_insert((0, now));
        if entry.1 <= now {
            *entry = (0, now + Duration::from_secs(60));
        }
        entry.0 = entry.0.saturating_add(1);
        entry.0 <= limit.max()
    }

    pub fn blocked(&self, limit: Limit, ip: IpAddr) -> bool {
        self.0
            .get(&(limit, ip))
            .is_some_and(|(count, expires)| *expires > Instant::now() && *count > limit.max())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Public,
    Profile,
    Adults,
}

#[derive(Clone)]
struct Policy {
    methods: HashMap<(String, Method), Access>,
    spec: Arc<Value>,
}

pub struct Api {
    router: Router<Shared>,
    methods: HashMap<(String, Method), Access>,
}

impl Api {
    pub fn route(
        &mut self,
        path: &str,
        method: Method,
        access: Access,
        handler: MethodRouter<Shared>,
    ) {
        self.router = std::mem::take(&mut self.router).route(path, handler);
        assert!(self.methods.insert((path.into(), method), access).is_none());
    }

    fn spec(&self) -> Value {
        let mut paths = Map::new();
        for ((path, method), access) in &self.methods {
            // Fastify describes the trailing wildcard in the path only.
            let named = path.split("/{*").next().unwrap_or(path);
            let params: Vec<_> = named.split('/').filter_map(|part| part.strip_prefix('{')?.strip_suffix('}'))
                .map(|name| json!({"name": name, "in": "path", "required": true, "schema": {"type": "string"}})).collect();
            let mut operation_id = method.to_string();
            for part in named.split('/').filter(|part| !part.is_empty()) {
                operation_id.push('_');
                operation_id.extend(
                    part.trim_matches(['{', '}'])
                        .chars()
                        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '_' }),
                );
            }
            let mut operation = json!({
                "tags": [path.split('/').nth(1).unwrap_or("api")],
                "operationId": operation_id.replacen('_', "_api_", 1),
                "security": if *access == Access::Public { json!([]) } else { json!([{"bearer": []}]) },
                "responses": {"200": {"description": "OK"}, "401": {"description": "Missing or invalid token"}, "403": {"description": "Not allowed for this token or profile"}},
            });
            if !params.is_empty() {
                operation["parameters"] = json!(params);
            }
            paths
                .entry(format!("/api/v1{}", path.replace("{*", "{")))
                .or_insert_with(|| json!({}))[method.as_str().to_ascii_lowercase()] = operation;
        }
        json!({
            "openapi": "3.0.3",
            "info": {
                "title": "Nerdflix API", "version": "1",
                "description": "Generated from the server's routes. Send `Authorization: Bearer <token>` (admin token or a paired device token); admin tokens may add `X-Profile: <id>` to act as another profile. Request and response bodies are JSON unless noted; see the web client (`web/api.js`) for usage."
            },
            "components": {"securitySchemes": {"bearer": {"type": "http", "scheme": "bearer"}}},
            "security": [{"bearer": []}],
            "paths": paths,
        })
    }
}

pub fn start_background(
    state: &Shared,
) -> (
    tokio::task::JoinHandle<()>,
    Vec<tokio::task::JoinHandle<()>>,
) {
    let mut workers = crate::admin::start_backups(state);
    workers.push(crate::live::start_refresh(state));
    workers.push(crate::trash::worker(state));
    workers.push(crate::app_files::worker(state));
    workers.push(crate::copies::resume(state));
    let recorder = crate::recordings::start(state);
    workers.extend(crate::remotes::start(state));
    workers.push(crate::remote_access::start(state));
    workers.push(crate::direct::start(state));
    workers.push(crate::vpn::worker(state.clone()));
    workers.extend(crate::pangolin_connector::start(state));
    workers.push(sweep_playback(state));
    (recorder, workers)
}

/// Ends conversions that nobody has asked for lately.
pub fn sweep_playback(state: &Shared) -> tokio::task::JoinHandle<()> {
    let state = Arc::downgrade(state);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(15));
        loop {
            interval.tick().await;
            let Some(state) = state.upgrade() else {
                break;
            };
            state.playback.sweep();
            playback::watch_limits(&state).await;
            crate::webhooks::expired(&state).await;
        }
    })
}

/// Text only. Films and downloads need their length and ranges, and images are already small.
fn compressible(
    _: StatusCode,
    _: axum::http::Version,
    headers: &HeaderMap,
    _: &axum::http::Extensions,
) -> bool {
    let kind = headers
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or("");
    matches!(
        kind.trim(),
        "application/json"
            | "application/javascript"
            | "application/wasm"
            | "text/css"
            | "text/html"
            | "image/svg+xml"
    )
}

pub fn router(state: Shared, web: PathBuf) -> Router {
    use axum::routing::get;
    let mut api = Api {
        router: Router::new(),
        methods: HashMap::new(),
    };
    api.route(
        "/health",
        Method::GET,
        Access::Public,
        get(|| async { ok() }),
    );
    api.route(
        "/openapi.json",
        Method::GET,
        Access::Public,
        get(
            |axum::Extension(policy): axum::Extension<Policy>| async move {
                Json((*policy.spec).clone())
            },
        ),
    );
    api.route(
        "/endpoints",
        Method::GET,
        Access::Profile,
        get(|State(state): State<Shared>| async move {
            Json(nerdflix_client::Endpoints {
                lan: state.lan_url(),
                direct: state.direct.endpoint(),
            })
        }),
    );
    // Linked libraries compare versions. A server without this route predates it.
    api.route(
        "/version",
        Method::GET,
        Access::Profile,
        get(|| async {
            let version = std::env::var("APP_VERSION")
                .ok()
                .filter(|version| version.starts_with(|ch: char| ch.is_ascii_digit()))
                .unwrap_or_else(|| env!("CARGO_PKG_VERSION").into());
            Json(json!({ "version": version }))
        }),
    );
    if state.capabilities.embedded() {
        api.route("/host", Method::GET, Access::Profile, get(
            |State(state): State<Shared>, axum::Extension(principal): axum::Extension<crate::auth::Principal>| async move {
                with_db(state, move |db, state| {
                    let kids: bool = db.query_row("SELECT kids <> 0 FROM profiles WHERE id=?1",
                        [principal.profile], |row| row.get(0))?;
                    Ok(Json(json!({ "version": 1, "id": state.host_id, "profileKids": kids, "capabilities": state.capabilities })))
                }).await
            }
        ));
    }
    account::routes(&mut api);
    crate::connect::routes(&mut api);
    crate::profile_preferences::routes(&mut api);
    crate::webvideo::routes(&mut api);
    crate::vpn::routes(&mut api);
    crate::agents::routes(&mut api);
    crate::books::routes(&mut api);
    crate::captions::routes(&mut api);
    crate::admin::routes(&mut api);
    crate::assets::routes(&mut api);
    crate::backup::routes(&mut api);
    crate::extras::routes(&mut api);
    crate::file_ops::routes(&mut api);
    catalog::routes(&mut api);
    crate::content::routes(&mut api);
    crate::copies::routes(&mut api);
    crate::direct::routes(&mut api);
    crate::lists::routes(&mut api);
    crate::live::routes(&mut api);
    crate::metadata::routes(&mut api);
    crate::markers::routes(&mut api);
    playback::routes(&mut api);
    crate::podcasts::routes(&mut api);
    crate::recordings::routes(&mut api);
    crate::remotes::routes(&mut api);
    crate::requests::routes(&mut api);
    crate::ripping::routes(&mut api);
    crate::remote_access::routes(&mut api);
    crate::scanner::routes(&mut api);
    crate::taste::routes(&mut api);
    crate::together::routes(&mut api);
    crate::trash::routes(&mut api);
    crate::tv::routes(&mut api);
    crate::upcoming::routes(&mut api);
    crate::webhooks::routes(&mut api);
    let policy = Policy {
        spec: Arc::new(api.spec()),
        methods: api.methods,
    };
    let api = api
        .router
        .layer(middleware::from_fn(check_json_body))
        .fallback(api_not_found);
    Router::new()
        .route(
            "/agent-relay/{key}/{id}/{*asset}",
            get(crate::agents::relay),
        )
        .nest("/api", api.clone())
        .nest("/api/v1", api)
        .fallback_service(crate::static_web::router(web))
        .layer(middleware::from_fn_with_state(state.clone(), authorize))
        .layer(axum::Extension(policy))
        .layer(
            CompressionLayer::new()
                .quality(CompressionLevel::Fastest)
                .compress_when(SizeAbove::new(1024).and(compressible)),
        )
        .layer(middleware::from_fn(headers))
        .with_state(state)
}

// Fastify rejects an explicitly JSON-typed empty request before invoking the
// handler, including DELETE handlers that would otherwise ignore the body.
async fn check_json_body(req: Request, next: Next) -> Response {
    if matches!(
        *req.method(),
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    ) && req.body().size_hint().exact() == Some(0)
        && req
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| {
                v.split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .eq_ignore_ascii_case("application/json")
            })
    {
        return (StatusCode::BAD_REQUEST, [("content-type", "application/json; charset=utf-8")],
            r#"{"statusCode":400,"code":"FST_ERR_CTP_EMPTY_JSON_BODY","error":"Bad Request","message":"Body cannot be empty when content-type is set to 'application/json'"}"#).into_response();
    }
    next.run(req).await
}

fn api_path(path: &str) -> Option<&str> {
    for prefix in ["/api/v1", "/api"] {
        if let Some(rest) = path
            .strip_prefix(prefix)
            .filter(|rest| rest.is_empty() || rest.starts_with('/'))
        {
            return Some(rest);
        }
    }
    None
}

pub fn client_ip(req: &Request, state: &AppState) -> IpAddr {
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map_or(IpAddr::V4(Ipv4Addr::LOCALHOST), |info| info.0.ip());
    if (state.trust_proxy || (peer.is_loopback() && !state.capabilities.embedded()))
        && let Some(forwarded) = req
            .headers()
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
    {
        if state.trust_proxy {
            return forwarded
                .split(',')
                .find_map(|address| address.trim().parse().ok())
                .unwrap_or(peer);
        }
        return forwarded
            .rsplit(',')
            .filter_map(|address| address.trim().parse::<IpAddr>().ok())
            .find(|address| !address.is_loopback())
            .unwrap_or(peer);
    }
    peer
}

pub fn bearer(headers: &HeaderMap) -> &str {
    headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or("")
}

pub fn rate_hit(state: &AppState, limit: Limit, ip: IpAddr) -> ApiResult<()> {
    if state.limits.lock().unwrap().hit(limit, ip) {
        Ok(())
    } else {
        Err(ApiError::rate("too many requests, slow down"))
    }
}

async fn authorize(
    State(state): State<Shared>,
    mut req: Request,
    next: Next,
) -> ApiResult<Response> {
    let lan = req
        .extensions()
        .get::<crate::host_listener::LanClient>()
        .is_some();
    if lan && state.auth.is_root(bearer(req.headers())) {
        return Err(ApiError::forbidden(
            "the host administrator credential is local only",
        ));
    }
    if !state.capabilities.exposure && req.uri().path().starts_with("/agent-relay/") {
        return Err(ApiError::forbidden("this host has no agent relay"));
    }
    if req
        .extensions()
        .get::<crate::direct::ConnectionClass>()
        .is_some()
        && state.auth.is_root(bearer(req.headers()))
    {
        return Err(ApiError::forbidden(
            "the admin token is not accepted on the direct listener; use an admin device",
        ));
    }
    if api_path(req.uri().path()).is_none() {
        let path = req.uri().path().to_ascii_lowercase();
        if api_path(&path).is_none() {
            return Ok(next.run(req).await);
        }
    }
    let ip = client_ip(&req, &state);
    let matched = req
        .extensions()
        .get::<MatchedPath>()
        .and_then(|path| api_path(path.as_str()));
    let method = if req.method() == Method::HEAD {
        Method::GET
    } else {
        req.method().clone()
    };
    if lan && !crate::host_listener::allowed(&method, matched) {
        return Err(ApiError::forbidden(
            "this action is available on the hosting device only",
        ));
    }
    if matched.is_some_and(|path| {
        let family = path.split('/').nth(1).unwrap_or("");
        let caps = state.capabilities;
        let by_capability = match family {
            "direct" | "pangolin" | "tunnel" | "domain" | "dns" | "tailscale" | "agent"
            | "agents" => !caps.exposure,
            "upload" | "rip" => !caps.writable_media,
            "remotes" | "app" | "update" | "youtube" => !caps.platform_helpers,
            "subtitles" => !caps.transcode,
            "trickplay" | "download" => !caps.transcode || caps.embedded(),
            "backup" | "keys" | "metadata" | "tmdb" | "webhooks" | "scrobble" | "podcasts"
            | "librivox" => !caps.admin,
            "settings" => method != Method::GET && !caps.admin,
            _ => false,
        };
        // A library that lives on another device's storage is managed from that device.
        let embedded_only = caps.embedded()
            && ((method != Method::GET
                && (matches!(family, "library" | "libraries")
                    || (family == "recordings" && !caps.dvr)
                    || (family == "live"
                        && path != "/live/channels/{id}/playback"
                        && (!caps.dvr
                            || !matches!(
                                path,
                                "/live/sources"
                                    | "/live/sources/{id}"
                                    | "/live/sources/{id}/refresh"
                                    | "/live/channels/{id}"
                            )))))
                || matches!(path, "/library/issues" | "/libraries/browse")
                || (family == "media"
                    && path != "/media/{id}/playback"
                    && path != "/media/{id}/progress"
                    && path != "/media/{id}/watched"
                    && path != "/media/{id}/markers"
                    && method != Method::GET)
                || matches!(path, "/media/{id}/trickplay"));
        by_capability || embedded_only
    }) {
        return Err(ApiError::forbidden(
            "this host does not support that operation",
        ));
    }
    let access = matched
        .and_then(|path| {
            req.extensions()
                .get::<Policy>()?
                .methods
                .get(&(path.to_owned(), method))
        })
        .copied()
        .unwrap_or(Access::Adults);
    match matched {
        Some("/pair/start" | "/agents/pair/start") => rate_hit(&state, Limit::PairStart, ip)?,
        Some("/pair/poll") => rate_hit(&state, Limit::PairPoll, ip)?,
        Some("/invites/redeem") => rate_hit(&state, Limit::Invite, ip)?,
        _ => {}
    }
    let connecting = matched.is_some_and(|path| path.starts_with("/connect/"));
    req.extensions_mut().insert(ip);
    if access == Access::Public {
        return Ok(next.run(req).await);
    }
    if state.limits.lock().unwrap().blocked(Limit::BadAuth, ip) {
        return Err(ApiError::rate("too many requests, slow down"));
    }
    let token = bearer(req.headers()).to_owned();
    let as_profile = req
        .headers()
        .get("x-profile")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<i64>().ok())
        .filter(|id| *id > 1);
    let principal = with_db(state.clone(), move |db, state| {
        let Some(mut principal) = state.auth.authenticate(db, &token)? else {
            return Ok(None);
        };
        if let Some(id) = as_profile.filter(|_| principal.role == Role::Admin)
            && account::profile_exists(db, id)?
        {
            principal.profile = id;
        }
        let kids = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM profiles WHERE id = ? AND kids <> 0)",
            [principal.profile],
            |row| row.get::<_, bool>(0),
        )?;
        if connecting
            && !db.query_row(
                "SELECT EXISTS(SELECT 1 FROM profiles WHERE id = ? AND coalesce(pin, '') = '')",
                [principal.profile],
                |row| row.get::<_, bool>(0),
            )?
        {
            return Err(ApiError::forbidden("Use an unlocked profile"));
        }
        if access == Access::Adults && kids {
            return Err(ApiError::forbidden("not allowed for this profile"));
        }
        Ok(Some(principal))
    })
    .await?;
    let Some(principal) = principal else {
        state.limits.lock().unwrap().hit(Limit::BadAuth, ip);
        return Err(ApiError::unauthorized());
    };
    req.extensions_mut().insert(principal);
    Ok(next.run(req).await)
}

async fn api_not_found(req: Request) -> Response {
    let message = format!("Route {}:{} not found", req.method(), req.uri());
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "message": message, "error": "Not Found", "statusCode": 404 })),
    )
        .into_response()
}

async fn headers(req: Request, next: Next) -> Response {
    let secure = req
        .extensions()
        .get::<crate::direct::ConnectionClass>()
        .is_some()
        || req
            .headers()
            .get("x-forwarded-proto")
            .is_some_and(|value| value == "https");
    let relay = req
        .extensions()
        .get::<MatchedPath>()
        .is_some_and(|path| path.as_str() == "/agent-relay/{key}/{id}/{*asset}");
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("x-frame-options", HeaderValue::from_static("SAMEORIGIN"));
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    if secure {
        headers.insert(
            "strict-transport-security",
            HeaderValue::from_static("max-age=15552000"),
        );
    }
    if relay {
        headers.insert("cache-control", HeaderValue::from_static("no-cache"));
    }
    response
}

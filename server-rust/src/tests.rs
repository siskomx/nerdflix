use std::{path::PathBuf, sync::Mutex};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
    response::Response,
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use crate::{
    auth::Auth,
    db,
    http::{self, AppState, Limits},
    playback::Playback,
};

fn app(work: &TempDir) -> Router {
    http::router(
        app_state(work),
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web"),
    )
}

pub(crate) fn app_state(work: &TempDir) -> http::Shared {
    let mut connection = db::open(&work.path().join("library.db")).unwrap();
    let (auth, _) = Auth::init(&mut connection, Some("test-admin".into())).unwrap();
    let media = work.path().join("test.mp4");
    std::fs::write(&media, b"0123456789").unwrap();
    connection.execute(
        "INSERT INTO media (id, path, title, kind, size, duration, probed, width, height, vcodec, acodec, certification)
         VALUES (1, ?, 'The Fixture', 'video', 10, 100, 1, 1920, 1080, 'h264', 'aac', 'R')",
        params![media.to_str().unwrap()],
    ).unwrap();
    std::sync::Arc::new(AppState {
        db: Mutex::new(connection),
        db_work: Default::default(),
        db_closing: Default::default(),
        _database_lock: None,
        auth,
        host_id: "fixture".into(),
        storage: None,
        webdav: Default::default(),
        tv_open: Default::default(),
        receivers: Default::default(),
        vpn: Default::default(),
        live_health: Default::default(),
        air_dates: Default::default(),
        screen: Default::default(),
        together: Default::default(),
        saves: Default::default(),
        capabilities: crate::HostCapabilities::standalone(),
        public_url: None,
        port: 8080,
        trust_proxy: false,
        limits: Mutex::new(Limits::default()),
        media_root: work.path().to_str().unwrap().into(),
        recording_dir: None,
        local_device_id: None,
        data_dir: work.path().into(),
        scan_lock: tokio::sync::Mutex::new(()),
        scans: Default::default(),
        metadata_lock: tokio::sync::Mutex::new(()),
        recorder: crate::recordings::Recorder::default(),
        extras: crate::extras::Runtime::default(),
        assets: crate::assets::Builder::default(),
        agents: crate::agents::Hub::default(),
        mounts: crate::remotes::Mounts::default(),
        remote: crate::remote_access::Runtime::default(),
        rip: crate::ripping::Rip::default(),
        direct: crate::direct::Runtime::new(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web"),
        ),
        playback: Playback::new("ffmpeg".into(), "ffprobe".into(), work.path().into()).unwrap(),
    })
}

async fn request(
    router: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> Response {
    let mut request = Request::builder().method(method).uri(path);
    if let Some(token) = token {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    if body.is_some() {
        request = request.header("content-type", "application/json");
    }
    router
        .clone()
        .oneshot(
            request
                .body(body.map_or_else(Body::empty, |value| Body::from(value.to_string())))
                .unwrap(),
        )
        .await
        .unwrap()
}

async fn json_body(response: Response, status: StatusCode) -> Value {
    let actual = response.status();
    let bytes = to_bytes(response.into_body(), 4 << 20).await.unwrap();
    assert_eq!(actual, status, "{}", String::from_utf8_lossy(&bytes));
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn protected_operations_require_a_session_on_both_prefixes() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let spec = json_body(
        request(&router, "GET", "/api/openapi.json", None, None).await,
        StatusCode::OK,
    )
    .await;
    let mut cases = vec![];
    for (template, methods) in spec["paths"].as_object().unwrap() {
        let path = template
            .split('/')
            .map(|s| if s.starts_with('{') { "1" } else { s })
            .collect::<Vec<_>>()
            .join("/");
        for (method, operation) in methods.as_object().unwrap() {
            if operation["security"] == json!([]) {
                continue;
            }
            assert_eq!(operation["security"], json!([{"bearer":[]}]));
            for url in [path.clone(), path.replacen("/api/v1/", "/api/", 1)] {
                cases.push((method.to_uppercase(), url));
            }
        }
    }
    assert!(cases.len() >= 360);
    // Use fresh app fixtures to test authorization independently of rate limiting.
    for chunk in cases.chunks(24) {
        let fixture = TempDir::new().unwrap();
        let instance = app(&fixture);
        for (method, path) in chunk {
            let response = request(&instance, method, path, None, None).await;
            assert_eq!(
                response.status(),
                StatusCode::UNAUTHORIZED,
                "{method} {path}"
            );
            assert_eq!(
                json_body(response, StatusCode::UNAUTHORIZED).await,
                json!({"error":"unauthorized"})
            );
        }
    }
    println!(
        "Verified {} protected method/path combinations",
        cases.len()
    );
}

#[tokio::test]
async fn alias_and_static_requests_use_the_same_api_policies() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    for prefix in ["/api", "/api/v1"] {
        let health = request(&router, "GET", &format!("{prefix}/health"), None, None).await;
        assert_eq!(health.headers()["x-frame-options"], "SAMEORIGIN");
        assert_eq!(json_body(health, StatusCode::OK).await, json!({"ok": true}));
        assert_eq!(
            request(&router, "GET", &format!("{prefix}/me"), None, None)
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let admin = request(
            &router,
            "GET",
            &format!("{prefix}/me"),
            Some("test-admin"),
            None,
        )
        .await;
        assert_eq!(
            json_body(admin, StatusCode::OK).await,
            json!({"kind": "admin", "profile": 1, "root": true, "profileName": "Admin", "profileKids": false, "locked": false})
        );
        assert_eq!(
            request(
                &router,
                "GET",
                &format!("{prefix}/unregistered"),
                None,
                None
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            request(
                &router,
                "GET",
                &format!("{prefix}/unregistered"),
                Some("test-admin"),
                None
            )
            .await
            .status(),
            StatusCode::NOT_FOUND
        );
    }
    for path in ["/", "/api.js"] {
        let response = request(&router, "GET", path, None, None).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "no-cache");
    }
}

#[tokio::test]
async fn direct_listener_rejects_root_credentials_but_allows_health() {
    let work = TempDir::new().unwrap();
    let router = app(&work).layer(axum::Extension(crate::direct::ConnectionClass));
    let denied = request(&router, "GET", "/api/v1/me", Some("test-admin"), None).await;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    let health = request(&router, "GET", "/api/health", None, None).await;
    assert_eq!(json_body(health, StatusCode::OK).await, json!({"ok": true}));
}

#[tokio::test]
async fn partial_mp4_detection_handles_standard_and_extended_box_sizes() {
    let work = TempDir::new().unwrap();
    let file = work.path().join("clip.mp4");
    std::fs::write(&file, b"\0\0\0\x08ftyp\0\0\0\x14mdat").unwrap();
    assert!(crate::playback::is_partial(&file).await);
    std::fs::write(&file, b"\0\0\0\x01mdat\0\0\0\0\0\0\0\x10").unwrap();
    assert!(!crate::playback::is_partial(&file).await);
    std::fs::write(&file, b"\0\0\0\0mdat").unwrap();
    assert!(!crate::playback::is_partial(&file).await);
}

#[tokio::test]
async fn pairing_enforces_poll_secret_and_persists_a_restricted_device() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let profile = json_body(
        request(
            &router,
            "POST",
            "/api/profiles",
            Some("test-admin"),
            Some(json!({"name": "Kids", "kids": true, "maxRating": "PG"})),
        )
        .await,
        StatusCode::OK,
    )
    .await;
    let pair = json_body(
        request(
            &router,
            "POST",
            "/api/v1/pair/start",
            None,
            Some(json!({"name": "TV"})),
        )
        .await,
        StatusCode::OK,
    )
    .await;
    let code = &pair["code"];
    let secret = &pair["pollSecret"];
    assert_eq!(
        json_body(
            request(
                &router,
                "POST",
                "/api/pair/poll",
                None,
                Some(json!({"code": code, "pollSecret": "wrong"}))
            )
            .await,
            StatusCode::OK
        )
        .await["status"],
        "expired"
    );
    assert_eq!(
        json_body(
            request(
                &router,
                "POST",
                "/api/pair/approve",
                Some("test-admin"),
                Some(json!({"code": code, "profileId": profile["id"]}))
            )
            .await,
            StatusCode::OK
        )
        .await["name"],
        "TV"
    );
    let poll = || {
        request(
            &router,
            "POST",
            "/api/pair/poll",
            None,
            Some(json!({"code": code, "pollSecret": secret})),
        )
    };
    let result = json_body(poll().await, StatusCode::OK).await;
    let token = result["token"].as_str().unwrap();
    assert_eq!(
        json_body(poll().await, StatusCode::OK).await["status"],
        "expired"
    );
    let me = json_body(
        request(&router, "GET", "/api/v1/me", Some(token), None).await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(me["profileName"], "Kids");
    assert_eq!(me["profileKids"], true);
    assert_eq!(
        request(&router, "GET", "/api/profiles", Some(token), None)
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(&router, "GET", "/api/devices", Some(token), None)
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(&router, "POST", "/api/media/1/playback", Some(token), None)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(&router, "GET", "/api/stream/1", Some(token), None)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    let admin_progress = request(
        &router,
        "PUT",
        "/api/media/1/progress",
        Some("test-admin"),
        Some(json!({"pos": 20, "duration": 100})),
    )
    .await;
    assert_eq!(admin_progress.status(), StatusCode::OK);
    for prefix in ["/api", "/api/v1"] {
        let home = json_body(
            request(&router, "GET", &format!("{prefix}/home"), Some(token), None).await,
            StatusCode::OK,
        )
        .await;
        let asset = json_body(
            request(&router, "GET", "/shared/home.json", None, None).await,
            StatusCode::OK,
        )
        .await;
        assert_eq!(home["layout"], asset);
        assert_eq!(home["stats"]["items"], 0);
        assert_eq!(home["continueWatching"], json!([]));

        let hidden = request(
            &router,
            "DELETE",
            &format!("{prefix}/history"),
            Some(token),
            None,
        )
        .await;
        assert_eq!(hidden.status(), StatusCode::FORBIDDEN);
    }
    let db = Connection::open(work.path().join("library.db")).unwrap();
    let saved_progress: i64 = db
        .query_row("SELECT count(*) FROM progress", [], |row| row.get(0))
        .unwrap();
    assert_eq!(saved_progress, 1);
    let stored: String = db
        .query_row("SELECT token_hash FROM devices", [], |row| row.get(0))
        .unwrap();
    assert_eq!(stored, hex::encode(crate::auth::sha(token)));
}

#[tokio::test]
async fn signed_playback_and_ranges_work_without_an_auth_header() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let playback = json_body(
        request(
            &router,
            "POST",
            "/api/media/1/playback",
            Some("test-admin"),
            None,
        )
        .await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(playback["mode"], "direct");
    let url = playback["url"].as_str().unwrap();
    let response = router
        .clone()
        .oneshot(
            Request::get(url)
                .header("range", "bytes=2-4")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(response.headers()["content-range"], "bytes 2-4/10");
    assert_eq!(
        &to_bytes(response.into_body(), 100).await.unwrap()[..],
        b"234"
    );
    assert_eq!(
        request(&router, "GET", &format!("{url}x"), None, None)
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        json_body(
            request(
                &router,
                "PUT",
                "/api/media/1/progress",
                Some("test-admin"),
                Some(json!({"pos": 30, "duration": 100}))
            )
            .await,
            StatusCode::OK
        )
        .await,
        json!({"ok": true})
    );
    let history = json_body(
        request(&router, "GET", "/api/history", Some("test-admin"), None).await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        history[0]["progress"],
        json!({"pos": 30.0, "duration": 100.0, "watched": false, "resumable": true})
    );
}

#[test]
fn pre_profile_installations_keep_history_and_device_credentials() {
    let work = TempDir::new().unwrap();
    let path = work.path().join("library.db");
    let old = Connection::open(&path).unwrap();
    old.execute_batch(
        "CREATE TABLE media (id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, size INTEGER NOT NULL);
         INSERT INTO media VALUES (2, '/media/f.mp4', 'Fixture', 'video', 10);
         CREATE TABLE progress (media_id INTEGER PRIMARY KEY, pos REAL, duration REAL, watched INTEGER, updated INTEGER);
         INSERT INTO progress VALUES (2, 30, 100, 0, 1);
         CREATE TABLE watchlist (media_id INTEGER PRIMARY KEY, added INTEGER);
         INSERT INTO watchlist VALUES (2, 1);
         CREATE TABLE devices (id INTEGER PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER);
         CREATE TABLE settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
         INSERT INTO settings VALUES ('admin_token', 'old-admin'), ('stream_key', 'stream-seed');"
    ).unwrap();
    old.execute(
        "INSERT INTO devices VALUES (1, 'old TV', ?, 1, NULL)",
        [hex::encode(crate::auth::sha("old-device"))],
    )
    .unwrap();
    old.close().unwrap();
    let mut migrated = db::open(&path).unwrap();
    let (auth, first_run) = Auth::init(&mut migrated, None).unwrap();
    assert!(first_run.is_none());
    assert_eq!(
        auth.authenticate(&migrated, "old-admin")
            .unwrap()
            .unwrap()
            .root,
        Some(true)
    );
    assert_eq!(
        auth.authenticate(&migrated, "old-device")
            .unwrap()
            .unwrap()
            .id,
        Some(1)
    );
    assert_eq!(db::setting(&migrated, "admin_token").unwrap(), None);
    assert_eq!(
        db::setting(&migrated, "stream_key").unwrap().as_deref(),
        Some("stream-seed")
    );
    let history = db::rows(
        &migrated,
        "SELECT profile_id, media_id, pos FROM progress",
        [],
    )
    .unwrap();
    assert_eq!(
        history,
        vec![json!({"profile_id": 1, "media_id": 2, "pos": 30.0})]
    );
    let watchlist = db::rows(&migrated, "SELECT profile_id, media_id FROM watchlist", []).unwrap();
    assert_eq!(watchlist, vec![json!({"profile_id": 1, "media_id": 2})]);
    drop(migrated);
    assert_eq!(
        db::rows(
            &db::open(&path).unwrap(),
            "SELECT profile_id, media_id, pos FROM progress",
            []
        )
        .unwrap(),
        history
    );
}

#[tokio::test(start_paused = true)]
async fn live_refresh_revisits_only_stale_enabled_sources_after_an_hour() {
    use std::{
        sync::Arc,
        time::{Duration, Instant},
    };

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let observed = requests.clone();
    let stream_url = format!("{origin}/stream.ts");
    let provider = Router::new().route(
        "/{source}",
        axum::routing::get(
            move |axum::extract::Path(source): axum::extract::Path<String>| {
                let observed = observed.clone();
                let stream_url = stream_url.clone();
                async move {
                    if source == "stream.ts" {
                        return (StatusCode::OK, "fixture stream".to_owned());
                    }
                    let failing = source == "unavailable";
                    observed.lock().unwrap().push(source);
                    if failing {
                        (StatusCode::SERVICE_UNAVAILABLE, String::new())
                    } else {
                        (
                            StatusCode::OK,
                            format!("#EXTM3U\n#EXTINF:-1,Fixture Channel\n{stream_url}\n"),
                        )
                    }
                }
            },
        ),
    );
    let provider = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap() });
    let work = TempDir::new().unwrap();
    let state = app_state(&work);
    let now = crate::auth::now_ms();
    {
        let db = state.db.lock().unwrap();
        for (name, enabled, refreshed_at) in [
            ("unavailable", true, None),
            ("stale", true, Some(now - 13 * 3_600_000)),
            ("fresh", true, Some(now)),
            ("disabled", false, None),
        ] {
            db.execute(
                "INSERT INTO live_sources(type,name,url,enabled,refreshed_at) VALUES ('m3u',?,?,?,?)",
                params![name, format!("{origin}/{name}"), enabled, refreshed_at],
            ).unwrap();
        }
    }

    crate::live::start_refresh(&state);
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(3_599)).await;
    assert!(requests.lock().unwrap().is_empty());
    tokio::time::advance(Duration::from_secs(1)).await;

    // Keep virtual time at the first tick while real loopback and SQLite work finishes.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let imported = state.db.lock().unwrap().query_row(
            "SELECT EXISTS(SELECT 1 FROM live_channels WHERE source_id=2 AND name='Fixture Channel')",
            [], |row| row.get::<_, bool>(0),
        ).unwrap();
        if imported {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "refresh worker did not import the stale provider"
        );
        tokio::task::yield_now().await;
    }
    assert_eq!(*requests.lock().unwrap(), ["unavailable", "stale"]);
    let db = state.db.lock().unwrap();
    let timestamps: Vec<Option<i64>> = db
        .prepare("SELECT refreshed_at FROM live_sources ORDER BY id")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        timestamps[0], None,
        "failure must remain eligible for retry"
    );
    assert!(timestamps[1].is_some_and(|value| value >= now));
    assert_eq!(
        timestamps[2..],
        [Some(now), None],
        "fresh and disabled sources kept their timestamps"
    );
    provider.abort();
}

#[tokio::test]
async fn connect_delivery_and_ack_use_the_authenticated_profile() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let token = Some("test-admin");
    let mut poll = json!({"key":"b".repeat(32),"kind":"tv","name":"TV","capabilities":["open"]});
    let first = request(
        &router,
        "POST",
        "/api/connect/poll",
        token,
        Some(poll.clone()),
    )
    .await;
    let receiver = json_body(first, StatusCode::OK).await;
    let list = request(&router, "GET", "/api/v1/connect/devices", token, None).await;
    assert_eq!(list.headers()["cache-control"], "private, no-store");
    assert_eq!(
        json_body(list, StatusCode::OK).await["devices"][0]["id"],
        receiver["id"]
    );
    for kids in [true, false] {
        let profile = json_body(
            request(
                &router,
                "POST",
                "/api/profiles",
                token,
                Some(json!({"name": if kids { "Child" } else { "Other" }, "kids": kids})),
            )
            .await,
            StatusCode::OK,
        )
        .await;
        let other = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/connect/devices")
                    .header("authorization", "Bearer test-admin")
                    .header("x-profile", profile["id"].as_i64().unwrap().to_string())
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        if kids {
            assert_eq!(other.status(), StatusCode::FORBIDDEN);
        } else {
            assert_eq!(json_body(other, StatusCode::OK).await["devices"], json!([]));
        }
    }
    let msg = json!({"target":receiver["id"],"action":"open","url":"https://example.org/"});
    let sent = request(&router, "POST", "/api/connect/send", token, Some(msg)).await;
    let id = json_body(sent, StatusCode::OK).await["id"].clone();
    let delivery = request(
        &router,
        "POST",
        "/api/connect/poll",
        token,
        Some(poll.clone()),
    )
    .await;
    assert_eq!(
        json_body(delivery, StatusCode::OK).await["command"]["id"],
        id
    );
    poll["ack"] = json!({"id":id,"ok":true});
    let ack = request(&router, "POST", "/api/connect/poll", token, Some(poll)).await;
    assert!(json_body(ack, StatusCode::OK).await["command"].is_null());
    let path = format!("/api/connect/status?id={}", id.as_str().unwrap());
    let status = request(&router, "GET", &path, token, None).await;
    assert_eq!(
        json_body(status, StatusCode::OK).await["status"],
        "accepted"
    );
}

#[tokio::test]
async fn a_sharing_app_is_approved_by_code_and_receives_an_agent_key() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let pair = json_body(
        request(
            &router,
            "POST",
            "/api/agents/pair/start",
            None,
            Some(json!({"name": "Office PC"})),
        )
        .await,
        StatusCode::OK,
    )
    .await;
    let (code, secret) = (&pair["code"], &pair["pollSecret"]);
    // A device pairing cannot approve it, and a profile approval cannot mint it a device token.
    request(
        &router,
        "POST",
        "/api/pair/approve",
        Some("test-admin"),
        Some(json!({"code": code})),
    )
    .await;
    assert_eq!(
        json_body(
            request(
                &router,
                "POST",
                "/api/pair/poll",
                None,
                Some(json!({"code": code, "pollSecret": secret}))
            )
            .await,
            StatusCode::OK
        )
        .await["status"],
        "pending"
    );
    request(
        &router,
        "POST",
        "/api/agents/pair/approve",
        None,
        Some(json!({"code": code})),
    )
    .await;
    assert_eq!(
        json_body(
            request(
                &router,
                "POST",
                "/api/agents/pair/approve",
                Some("test-admin"),
                Some(json!({"code": code}))
            )
            .await,
            StatusCode::OK
        )
        .await["name"],
        "Office PC"
    );
    let poll = json_body(
        request(
            &router,
            "POST",
            "/api/pair/poll",
            None,
            Some(json!({"code": code, "pollSecret": secret})),
        )
        .await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(poll["status"], "approved");
    let key = poll["token"].as_str().unwrap();
    assert!(key.starts_with("hmpa_"));
    let agents = json_body(
        request(&router, "GET", "/api/agents", Some("test-admin"), None).await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(agents[0]["name"], "Office PC");
    // The key authenticates as an agent.
    let ok = request(&router, "GET", "/api/agent/poll", Some(key), None).await;
    assert!(ok.status() == StatusCode::NO_CONTENT || ok.status() == StatusCode::OK);
}

#[tokio::test]
async fn a_device_host_offers_administration_but_not_tunnels_or_helpers() {
    let work = TempDir::new().unwrap();
    let mut state = app_state(&work);
    std::sync::Arc::get_mut(&mut state).unwrap().capabilities =
        crate::HostCapabilities::local_only();
    let router = http::router(
        state,
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web"),
    );
    let status = |path: &'static str| {
        let router = router.clone();
        async move {
            request(&router, "GET", path, Some("test-admin"), None)
                .await
                .status()
        }
    };
    for open in ["/api/keys", "/api/profiles", "/api/settings"] {
        assert_ne!(status(open).await, StatusCode::FORBIDDEN, "{open}");
    }
    for closed in ["/api/pangolin", "/api/remotes", "/api/dns"] {
        assert_eq!(status(closed).await, StatusCode::FORBIDDEN, "{closed}");
    }
    let host = json_body(
        request(&router, "GET", "/api/host", Some("test-admin"), None).await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(host["capabilities"]["admin"], true);
    assert_eq!(host["capabilities"]["exposure"], false);
}

#[test]
fn tailscale_addresses_count_as_home_network_but_public_ones_do_not() {
    use std::net::Ipv4Addr;
    assert!(crate::is_home_network(Ipv4Addr::new(10, 0, 0, 5)));
    assert!(crate::is_home_network(Ipv4Addr::new(100, 100, 0, 1)));
    assert!(crate::is_tailnet(Ipv4Addr::new(100, 64, 0, 1)));
    assert!(crate::is_tailnet(Ipv4Addr::new(100, 127, 255, 254)));
    assert!(!crate::is_tailnet(Ipv4Addr::new(100, 63, 0, 1)));
    assert!(!crate::is_tailnet(Ipv4Addr::new(100, 128, 0, 1)));
    assert!(!crate::is_home_network(Ipv4Addr::new(8, 8, 8, 8)));
}

async fn pair(router: &Router, profile: i64) -> (String, i64) {
    let started = json_body(
        request(
            router,
            "POST",
            "/api/pair/start",
            None,
            Some(json!({"name": "peer"})),
        )
        .await,
        StatusCode::OK,
    )
    .await;
    let approval = json!({"code": started["code"], "profileId": profile});
    let approved = request(
        router,
        "POST",
        "/api/pair/approve",
        Some("test-admin"),
        Some(approval),
    )
    .await;
    assert_eq!(approved.status(), StatusCode::OK);
    let poll = json!({"code": started["code"], "pollSecret": started["pollSecret"]});
    let polled = json_body(
        request(router, "POST", "/api/pair/poll", None, Some(poll)).await,
        StatusCode::OK,
    )
    .await;
    let token = polled["token"].as_str().unwrap().to_owned();
    let me = json_body(
        request(router, "GET", "/api/me", Some(&token), None).await,
        StatusCode::OK,
    )
    .await;
    (token, me["id"].as_i64().unwrap())
}

async fn new_profile(router: &Router) -> i64 {
    json_body(
        request(
            router,
            "POST",
            "/api/profiles",
            Some("test-admin"),
            Some(json!({"name": "Friend"})),
        )
        .await,
        StatusCode::OK,
    )
    .await["id"]
        .as_i64()
        .unwrap()
}

#[tokio::test]
async fn a_shared_tv_opens_other_profiles_without_pairing_again() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let send = |method: &'static str, path: String, token: String, body: Option<Value>| {
        let router = router.clone();
        async move {
            let reply = request(&router, method, &path, Some(&token), body).await;
            let status = reply.status();
            (status, json_body(reply, status).await)
        }
    };
    let admin = || "test-admin".to_owned();
    let switch = || "/api/profile/switch".to_owned();
    let friend = new_profile(&router).await;
    let (_, kids) = send(
        "POST",
        "/api/profiles".into(),
        admin(),
        Some(json!({"name": "Kid", "kids": true})),
    )
    .await;
    let kids = kids["id"].as_i64().unwrap();
    let (tv, tv_id) = pair(&router, friend).await;
    let (_, bystander) = pair(&router, friend).await;
    let device = format!("/api/devices/{tv_id}");

    // Nothing is offered until the admin marks the TV, and the TV cannot mark itself.
    let (_, list) = send("GET", switch(), tv.clone(), None).await;
    assert_eq!(list, json!({"shared": false, "profiles": []}));
    let open = |id: i64| Some(json!({"id": id}));
    let shared = |on: bool| Some(json!({"shared": on}));
    assert_eq!(
        send("POST", switch(), tv.clone(), open(kids)).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        send("PUT", device.clone(), tv.clone(), shared(true))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        send("PUT", device.clone(), admin(), shared(true)).await.0,
        StatusCode::OK
    );
    let (_, list) = send("GET", switch(), tv.clone(), None).await;
    assert_eq!(list["profiles"].as_array().unwrap().len(), 3);

    // Opening the admin profile never gives the TV admin rights.
    let (_, opened) = send("POST", switch(), tv.clone(), open(1)).await;
    let first = opened["token"].as_str().unwrap().to_owned();
    let (_, me) = send("GET", "/api/me".into(), first.clone(), None).await;
    assert_eq!((&me["kind"], &me["profile"]), (&json!("device"), &json!(1)));
    // Nor can it approve a device that would outlive the shared TV. The paired TV still can.
    for (token, expected) in [
        (&first, StatusCode::FORBIDDEN),
        (&tv, StatusCode::NOT_FOUND),
    ] {
        let code = Some(json!({"code": "000000"}));
        let reply = send("POST", "/api/pair/approve".into(), token.clone(), code).await;
        assert_eq!(reply.0, expected);
    }
    // Opening it again replaces that sign-in.
    let (_, opened) = send("POST", switch(), tv.clone(), open(1)).await;
    let main = opened["token"].as_str().unwrap().to_owned();
    assert_eq!(
        send("GET", "/api/me".into(), first, None).await.0,
        StatusCode::UNAUTHORIZED
    );

    // A child cannot reach a grown-up's profile that has no PIN, and needs the right one when it has.
    let (_, opened) = send("POST", switch(), tv.clone(), open(kids)).await;
    let child = opened["token"].as_str().unwrap().to_owned();
    for id in [1, friend] {
        assert_eq!(
            send("POST", switch(), child.clone(), open(id)).await.0,
            StatusCode::FORBIDDEN
        );
    }
    send(
        "PUT",
        "/api/pin".into(),
        admin(),
        Some(json!({"pin": "4321"})),
    )
    .await;
    let (_, list) = send("GET", switch(), child.clone(), None).await;
    assert_eq!(list["profiles"][0]["locked"], true);
    assert_eq!(list["profiles"][0]["allowed"], true);
    assert_eq!(list["profiles"][1]["allowed"], false);
    for (pin, expected) in [
        (Value::Null, StatusCode::FORBIDDEN),
        (json!("1111"), StatusCode::FORBIDDEN),
        (json!("4321"), StatusCode::OK),
    ] {
        let body = Some(json!({"id": 1, "pin": pin}));
        assert_eq!(
            send("POST", switch(), child.clone(), body).await.0,
            expected
        );
    }
    // A profile the TV already has is unlocked with its own sign-in, admin profile included.
    let verify = "/api/profile/pin/verify".to_owned();
    let (_, opened) = send(
        "POST",
        switch(),
        tv.clone(),
        Some(json!({"id": 1, "pin": "4321"})),
    )
    .await;
    let saved = opened["token"].as_str().unwrap().to_owned();
    assert_ne!(saved, main);
    // The TV learns that the admin profile has a PIN even when it cannot load the list.
    let (_, me) = send("GET", "/api/me".into(), saved.clone(), None).await;
    assert_eq!(
        (&me["adminPin"], &me["locked"]),
        (&json!(true), &json!(false))
    );
    let wrong = send("POST", verify, saved.clone(), Some(json!({"pin": "1111"}))).await;
    assert_eq!(wrong.0, StatusCode::FORBIDDEN);

    // Turning sharing off signs out what was opened and leaves the paired TV alone.
    send("PUT", device.clone(), admin(), shared(false)).await;
    for gone in [&child, &saved] {
        assert_eq!(
            send("GET", "/api/me".into(), gone.clone(), None).await.0,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        send("GET", "/api/me".into(), tv.clone(), None).await.0,
        StatusCode::OK
    );
    // Revoking a shared TV revokes every profile on it, and no other device.
    send("PUT", device.clone(), admin(), shared(true)).await;
    let (_, opened) = send("POST", switch(), tv, open(kids)).await;
    let child = opened["token"].as_str().unwrap().to_owned();
    assert_eq!(
        send("DELETE", device, admin(), None).await.0,
        StatusCode::OK
    );
    assert_eq!(
        send("GET", "/api/me".into(), child, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (_, left) = send("GET", "/api/devices".into(), admin(), None).await;
    let ids: Vec<_> = left
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["id"].as_i64().unwrap())
        .collect();
    assert_eq!(ids, [bystander]);
}

async fn signed_link(router: &Router, token: &str) -> String {
    let offer = json_body(
        request(
            router,
            "POST",
            "/api/media/1/playback",
            Some(token),
            Some(json!({"caps": {"containers": ["mp4"], "video": ["h264"], "audio": ["aac"]}})),
        )
        .await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(offer["mode"], "direct", "{offer}");
    offer["url"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn revoking_a_device_ends_its_signed_links_only() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let profile = new_profile(&router).await;
    let (gone, gone_id) = pair(&router, profile).await;
    let gone_link = signed_link(&router, &gone).await;
    let root_link = signed_link(&router, "test-admin").await;
    let status = async |url: &str| request(&router, "GET", url, None, None).await.status();
    assert_eq!(status(&gone_link).await, StatusCode::OK);

    let removed = request(
        &router,
        "DELETE",
        &format!("/api/devices/{gone_id}"),
        Some("test-admin"),
        None,
    )
    .await;
    assert_eq!(removed.status(), StatusCode::OK);
    assert_eq!(status(&gone_link).await, StatusCode::UNAUTHORIZED);
    // SQLite hands the freed row number to the next device. That must not revive the old link.
    let (kept, kept_id) = pair(&router, profile).await;
    assert_eq!(kept_id, gone_id);
    assert_eq!(status(&gone_link).await, StatusCode::UNAUTHORIZED);
    assert_eq!(
        status(&signed_link(&router, &kept).await).await,
        StatusCode::OK
    );
    assert_eq!(status(&root_link).await, StatusCode::OK);
    // A link cannot be re-labelled as the administrator's by dropping the device part.
    let (head, sig) = gone_link.split_once("sig=").unwrap();
    assert_eq!(
        status(&format!("{head}sig={}", &sig[sig.len() - 43..])).await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn deleting_a_profile_signs_its_devices_out() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let profile = new_profile(&router).await;
    let (viewer, _) = pair(&router, profile).await;
    let (boss, boss_id) = pair(&router, profile).await;
    let promoted = request(
        &router,
        "PUT",
        &format!("/api/devices/{boss_id}"),
        Some("test-admin"),
        Some(json!({"role": "admin"})),
    )
    .await;
    assert_eq!(promoted.status(), StatusCode::OK);
    let link = signed_link(&router, &viewer).await;
    let deleted = request(
        &router,
        "DELETE",
        &format!("/api/profiles/{profile}"),
        Some("test-admin"),
        None,
    )
    .await;
    assert_eq!(deleted.status(), StatusCode::OK);
    let me = async |token: &str| request(&router, "GET", "/api/me", Some(token), None).await;
    assert_eq!(me(&viewer).await.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        request(&router, "GET", &link, None, None).await.status(),
        StatusCode::UNAUTHORIZED
    );
    // Promoted on purpose with the admin token, so it does not depend on the profile.
    assert_eq!(
        json_body(me(&boss).await, StatusCode::OK).await["kind"],
        "admin"
    );
}

#[tokio::test]
async fn moving_an_admin_device_to_another_profile_drops_admin() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let profile = new_profile(&router).await;
    let (token, id) = pair(&router, 1).await;
    let me = async || {
        let response = request(&router, "GET", "/api/me", Some(&token), None).await;
        json_body(response, StatusCode::OK).await
    };
    assert_eq!(me().await["kind"], "admin");
    let moved = request(
        &router,
        "PUT",
        &format!("/api/devices/{id}"),
        Some("test-admin"),
        Some(json!({"profileId": profile})),
    )
    .await;
    assert_eq!(moved.status(), StatusCode::OK);
    let now = me().await;
    assert_eq!(now["kind"], "device");
    assert_eq!(now["profile"], profile);
}

#[tokio::test]
async fn only_library_managers_see_server_paths() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let profile = new_profile(&router).await;
    let (viewer, _) = pair(&router, profile).await;
    for (token, visible) in [("test-admin", true), (viewer.as_str(), false)] {
        let item = request(&router, "GET", "/api/media/1", Some(token), None).await;
        let item = json_body(item, StatusCode::OK).await;
        assert_eq!(item["file"]["path"].is_string(), visible);
        assert_eq!(item["file"]["size"], 10);
        let home = request(&router, "GET", "/api/home", Some(token), None).await;
        let home = json_body(home, StatusCode::OK).await;
        assert_eq!(home["stats"]["source"].is_string(), visible);
    }
}

/// A paired device straight from the database, for code below the HTTP routes.
pub(crate) fn paired_device(state: &http::Shared, token: &str) -> crate::auth::Principal {
    use sha2::{Digest, Sha256};
    let db = state.db.lock().unwrap();
    db.execute(
        "INSERT INTO devices (name, token_hash, created_at, profile_id) VALUES ('TV', ?, 1, 1)",
        [hex::encode(Sha256::digest(token))],
    )
    .unwrap();
    state.auth.authenticate(&db, token).unwrap().unwrap()
}

/// Sends one request and returns its JSON.
async fn call(router: &Router, token: &str, method: &str, path: &str, body: Value) -> Value {
    let body = (!body.is_null()).then_some(body);
    json_body(
        request(router, method, path, Some(token), body).await,
        StatusCode::OK,
    )
    .await
}

#[tokio::test]
async fn a_profile_sees_only_the_libraries_chosen_for_it() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let profile = new_profile(&router).await;
    let (guest, _) = pair(&router, profile).await;
    let admin = "test-admin";
    let folder = |name: &str| {
        let path = work.path().join(name);
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join(format!("{name} (2001).mp4")), b"x").unwrap();
        json!({ "path": name })
    };
    let films = call(&router, admin, "POST", "/api/libraries", folder("Films")).await;
    let secret = call(&router, admin, "POST", "/api/libraries", folder("Secret")).await;
    call(&router, admin, "POST", "/api/scan", json!({})).await;
    let titles = async || {
        let movies = call(&router, &guest, "GET", "/api/movies", Value::Null).await;
        let names = movies["items"].as_array().unwrap().iter();
        let mut names: Vec<_> = names
            .map(|m| m["title"].as_str().unwrap().to_owned())
            .collect();
        names.retain(|name| name != "The Fixture");
        names.sort();
        names
    };
    assert_eq!(titles().await, ["Films", "Secret"]);
    let limits = format!("/api/profiles/{profile}");
    let only = json!({ "libraryIds": [films["id"]] });
    call(&router, admin, "PUT", &limits, only.clone()).await;
    assert_eq!(titles().await, ["Films"]);
    let hidden = "/api/search?q=Secret";
    let found = call(&router, &guest, "GET", hidden, Value::Null).await;
    assert_eq!(found["items"], json!([]));
    // Other settings leave the choice alone.
    call(&router, admin, "PUT", &limits, json!({ "maxStreams": 1 })).await;
    assert_eq!(titles().await, ["Films"]);
    for (path, body) in [
        ("/api/profiles/1", only.clone()),
        (limits.as_str(), json!({ "libraryIds": [999] })),
        (limits.as_str(), json!({ "libraryIds": "all" })),
    ] {
        let refused = request(&router, "PUT", path, Some(admin), Some(body)).await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
    }
    // A removed library does not turn "only this one" into "everything".
    let films = format!("/api/libraries/{}", films["id"]);
    call(&router, admin, "DELETE", &films, Value::Null).await;
    assert!(titles().await.is_empty());
    call(
        &router,
        admin,
        "PUT",
        &limits,
        json!({ "libraryIds": null }),
    )
    .await;
    assert_eq!(titles().await, ["Secret"]);
    assert!(secret["id"].is_i64());
}

#[tokio::test]
async fn a_rescan_keeps_the_titles_from_song_tags() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    std::fs::write(work.path().join("01 Low Tide.mp3"), b"song").unwrap();
    let scan = async || call(&router, "test-admin", "POST", "/api/scan", json!({})).await;
    scan().await;
    let path = work.path().join("library.db");
    // As if the tags had been read.
    Connection::open(&path)
        .unwrap()
        .execute(
            "UPDATE media SET probed=1, title='Low Tide', year=2024, show_key='low tide', artist='Band' WHERE kind='audio'",
            [],
        )
        .unwrap();
    scan().await;
    let song = || {
        Connection::open(&path)
            .unwrap()
            .query_row(
                "SELECT title, year, probed FROM media WHERE kind='audio'",
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<i64>>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .unwrap()
    };
    assert_eq!(song(), ("Low Tide".into(), Some(2024), 1));
    let found = call(
        &router,
        "test-admin",
        "GET",
        "/api/search?q=low%20tide",
        Value::Null,
    )
    .await;
    assert!(found.to_string().contains("Low Tide"), "{found}");

    // A library from before this was fixed is read again, once.
    Connection::open(&path)
        .unwrap()
        .execute("DELETE FROM settings WHERE k='song_tags_reread'", [])
        .unwrap();
    db::open(&path).unwrap();
    assert_eq!(song().2, 0);
}

#[tokio::test]
async fn a_deleted_title_waits_in_the_trash_and_can_come_back() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let admin = "test-admin";
    let film = work.path().join("Dune (1984).mp4");
    let subtitle = work.path().join("Dune (1984).en.srt");
    std::fs::write(&film, b"film").unwrap();
    std::fs::write(&subtitle, b"text").unwrap();
    call(&router, admin, "POST", "/api/scan", json!({})).await;
    let find = async || {
        let movies = call(&router, admin, "GET", "/api/movies", Value::Null).await;
        let movie = movies["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["title"] == "Dune");
        movie.map(|m| m["id"].as_i64().unwrap())
    };
    let path = format!("/api/media/{}", find().await.unwrap());
    call(&router, admin, "DELETE", &path, Value::Null).await;
    assert!(!film.exists() && !subtitle.exists());
    // A scan does not find it in the trash.
    call(&router, admin, "POST", "/api/scan", json!({})).await;
    assert_eq!(find().await, None);
    let trash = call(&router, admin, "GET", "/api/trash", Value::Null).await;
    assert_eq!(trash[0]["title"], "Dune");
    let entry = format!("/api/trash/{}", trash[0]["id"]);
    let restore = format!("{entry}/restore");

    let (guest, _) = pair(&router, new_profile(&router).await).await;
    for (method, path) in [
        ("GET", "/api/trash"),
        ("POST", &restore),
        ("DELETE", &entry),
    ] {
        let body = (method == "POST").then(|| json!({}));
        let refused = request(&router, method, path, Some(&guest), body).await;
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    }
    // Never write over a file that took its place.
    std::fs::write(&film, b"newer").unwrap();
    let refused = request(&router, "POST", &restore, Some(admin), Some(json!({}))).await;
    assert_eq!(refused.status(), StatusCode::CONFLICT);
    assert_eq!(std::fs::read(&film).unwrap(), b"newer");
    std::fs::remove_file(&film).unwrap();

    call(&router, admin, "POST", &restore, json!({})).await;
    assert_eq!(std::fs::read(&film).unwrap(), b"film");
    assert!(subtitle.exists());
    let path = format!("/api/media/{}", find().await.unwrap());
    call(&router, admin, "DELETE", &path, Value::Null).await;
    let trash = call(&router, admin, "GET", "/api/trash", Value::Null).await;
    let entry = format!("/api/trash/{}", trash[0]["id"]);
    call(&router, admin, "DELETE", &entry, Value::Null).await;
    assert!(!film.exists() && !work.path().join(crate::trash::FOLDER).exists());
}

#[tokio::test]
async fn viewers_request_titles_and_only_the_admin_decides() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let admin = "test-admin";
    let profile = new_profile(&router).await;
    let (guest, _) = pair(&router, profile).await;
    let (other, _) = pair(&router, new_profile(&router).await).await;
    let url = "/api/requests";
    let wish = json!({ "title": " Heat ", "year": 1995 });
    let made = call(&router, &guest, "POST", url, wish.clone()).await;
    let entry = format!("{url}/{}", made["id"]);
    for (body, status) in [
        (wish, StatusCode::CONFLICT),
        (json!({ "title": " " }), StatusCode::BAD_REQUEST),
        (
            json!({ "title": "Heat", "year": 3 }),
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let refused = request(&router, "POST", url, Some(&guest), Some(body)).await;
        assert_eq!(refused.status(), status);
    }
    let list = async |token: &str| call(&router, token, "GET", url, Value::Null).await;
    assert_eq!(list(&other).await, json!({ "manage": false, "items": [] }));
    assert_eq!(list(admin).await["items"][0]["title"], "Heat");
    let approve = json!({ "status": "approved" });
    let refused = request(&router, "PUT", &entry, Some(&guest), Some(approve.clone())).await;
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    let refused = request(&router, "DELETE", &entry, Some(&other), None).await;
    assert_eq!(refused.status(), StatusCode::NOT_FOUND);
    call(&router, admin, "PUT", &entry, approve).await;
    let mine = &list(&guest).await["items"];
    assert_eq!(
        (&mine[0]["status"], &mine[0]["available"]),
        (&json!("approved"), &json!(false))
    );
    std::fs::write(work.path().join("Heat (1995).mp4"), b"x").unwrap();
    call(&router, admin, "POST", "/api/scan", json!({})).await;
    assert_eq!(list(&guest).await["items"][0]["available"], true);
}

#[tokio::test]
async fn text_is_compressed_but_media_keeps_its_length() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let (token, _) = pair(&router, 1).await;
    let get = async |path: &str, range: Option<&str>| {
        let mut request = Request::builder()
            .uri(path)
            .header("accept-encoding", "gzip");
        if let Some(range) = range {
            request = request.header("range", range);
        }
        router
            .clone()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap()
    };

    let script = get("/app.js", None).await;
    assert_eq!(script.headers()["content-encoding"], "gzip");
    let etag = script.headers()["etag"].clone();
    let packed = to_bytes(script.into_body(), 4 << 20).await.unwrap();
    let plain = request(&router, "GET", "/app.js", None, None).await;
    assert!(!plain.headers().contains_key("content-encoding"));
    assert_eq!(plain.headers()["etag"], etag);
    let plain = to_bytes(plain.into_body(), 4 << 20).await.unwrap();
    assert!(packed.len() * 2 < plain.len());
    let mut unpacked = Vec::new();
    std::io::Read::read_to_end(
        &mut flate2::read::GzDecoder::new(packed.as_ref()),
        &mut unpacked,
    )
    .unwrap();
    assert_eq!(unpacked, plain);

    std::fs::write(work.path().join("test.mp4"), vec![7; 600_000]).unwrap();
    let link = signed_link(&router, &token).await;
    let film = get(&link, None).await;
    assert!(!film.headers().contains_key("content-encoding"));
    assert_eq!(film.headers()["content-length"], "600000");
    assert_eq!(
        to_bytes(film.into_body(), 4 << 20).await.unwrap().len(),
        600_000
    );
    let part = get(&link, Some("bytes=100-399999")).await;
    assert_eq!(part.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.headers()["content-length"], "399900");
}

#[tokio::test]
async fn last_seen_is_saved_at_most_once_a_minute() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let (token, id) = pair(&router, 1).await;
    let database = Connection::open(work.path().join("library.db")).unwrap();
    let now = crate::auth::now_ms();
    for (seen, saved) in [
        (Some(now - 30_000), false),
        (Some(now - 90_000), true),
        (Some(now + 90_000), true),
        (None, true),
    ] {
        database
            .execute(
                "UPDATE devices SET last_seen = ? WHERE id = ?",
                params![seen, id],
            )
            .unwrap();
        request(&router, "GET", "/api/me", Some(&token), None).await;
        let after: Option<i64> = database
            .query_row("SELECT last_seen FROM devices WHERE id = ?", [id], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(after != seen, saved, "{seen:?}");
    }
}

fn add_video(db: &Connection, id: i64, title: &str, show: Option<(i64, i64)>, added: i64) {
    db.execute(
        "INSERT INTO media (id, path, title, kind, size, duration, probed, season, episode, show_key, added_at, genres, year)
         VALUES (?1, 'x' || ?1, ?2, 'video', 1, 100, 1, ?3, ?4, CASE WHEN ?3 IS NOT NULL THEN lower(?2) END, ?5, '[\"Drama\"]', 2000)",
        params![id, title, show.map(|at| at.0), show.map(|at| at.1), added],
    )
    .unwrap();
}

#[tokio::test]
async fn a_daily_limit_and_allowed_hours_stop_playback() {
    let work = TempDir::new().unwrap();
    let state = app_state(&work);
    let router = http::router(state.clone(), work.path().into());
    let admin = "test-admin";
    let profile = new_profile(&router).await;
    let (token, _) = pair(&router, profile).await;
    let limits = format!("/api/profiles/{profile}");
    let play = json!({"caps": {"containers": ["mp4"], "video": ["h264"], "audio": ["aac"]}});
    let start = async || {
        request(
            &router,
            "POST",
            "/api/media/1/playback",
            Some(&token),
            Some(play.clone()),
        )
        .await
        .status()
    };
    let save = async || {
        call(
            &router,
            &token,
            "PUT",
            "/api/media/1/progress",
            json!({ "pos": 20, "duration": 100 }),
        )
        .await
    };
    assert_eq!(start().await, StatusCode::OK);
    assert!(call(&router, &token, "GET", "/api/me", Value::Null).await["screenTime"].is_null());

    let body = json!({ "dailyMinutes": 1, "timezone": "America/Los_Angeles" });
    call(&router, admin, "PUT", &limits, body).await;
    assert!(save().await["stop"].is_null());
    // Pretend that the last report was half a minute ago, twice.
    for (stopped, left) in [(false, 1), (true, 0)] {
        let earlier = std::time::Instant::now()
            .checked_sub(std::time::Duration::from_secs(31))
            .unwrap();
        state.screen.lock().unwrap().insert(profile, earlier);
        assert_eq!(save().await["stop"].is_string(), stopped);
        let me = call(&router, &token, "GET", "/api/me", Value::Null).await;
        assert_eq!(me["screenTime"]["leftMinutes"], left);
    }
    assert_eq!(start().await, StatusCode::FORBIDDEN);
    call(
        &router,
        admin,
        "PUT",
        &limits,
        json!({ "extraMinutes": 10 }),
    )
    .await;
    assert_eq!(start().await, StatusCode::OK);
    // A long silence is not watching.
    let earlier = std::time::Instant::now().checked_sub(std::time::Duration::from_secs(300));
    state
        .screen
        .lock()
        .unwrap()
        .insert(profile, earlier.unwrap());
    save().await;
    let me = call(&router, &token, "GET", "/api/me", Value::Null).await;
    assert_eq!(me["screenTime"]["leftMinutes"], 10);

    // An hour that has just passed is outside the allowed time in every zone.
    use chrono::Timelike;
    let hour = i64::from(chrono::Utc::now().hour());
    let body = json!({ "dailyMinutes": null, "timezone": "UTC", "hoursFrom": (hour + 2) % 24, "hoursTo": (hour + 3) % 24 });
    call(&router, admin, "PUT", &limits, body).await;
    assert!(save().await["stop"].as_str().unwrap().contains(":00"));
    assert_eq!(start().await, StatusCode::FORBIDDEN);
    let refused = request(
        &router,
        "PUT",
        &limits,
        Some(admin),
        Some(json!({ "timezone": "Mars" })),
    )
    .await;
    assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn a_thumbs_down_removes_a_title_from_suggestions() {
    let work = TempDir::new().unwrap();
    let state = app_state(&work);
    let router = http::router(state.clone(), work.path().into());
    let admin = "test-admin";
    {
        let db = state.db.lock().unwrap();
        for id in 10..16 {
            add_video(&db, id, &format!("Film {id}"), None, 1);
        }
    }
    let similar = async || {
        let detail = call(&router, admin, "GET", "/api/media/10", Value::Null).await;
        let ids = detail["similar"].as_array().unwrap().iter();
        (
            ids.map(|item| item["id"].as_i64().unwrap())
                .collect::<Vec<_>>(),
            detail["vote"].clone(),
        )
    };
    assert_eq!(similar().await, (vec![11, 12, 13, 14, 15], Value::Null));
    let vote = json!({ "vote": -1 });
    call(&router, admin, "PUT", "/api/media/12/rating", vote).await;
    assert_eq!(similar().await.0, [11, 13, 14, 15]);
    call(&router, admin, "POST", "/api/media/10/watched", json!({})).await;
    call(&router, admin, "POST", "/api/media/11/watched", json!({})).await;
    let liked = json!({ "vote": 1 });
    call(&router, admin, "PUT", "/api/media/10/rating", liked).await;
    assert_eq!(similar().await.1, 1);
    let home = call(&router, admin, "GET", "/api/home", Value::Null).await;
    // Film 11 was watched last, but Film 10 has the thumbs up.
    assert_eq!(home["because"][0]["because"], "Film 10");
    let ids: Vec<_> = home["because"][0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_i64().unwrap())
        .collect();
    assert_eq!(ids, [13, 14, 15]);
    let bad = request(
        &router,
        "PUT",
        "/api/media/10/rating",
        Some(admin),
        Some(json!({ "vote": 5 })),
    );
    assert_eq!(bad.await.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn new_episodes_of_started_shows_are_announced_once() {
    let work = TempDir::new().unwrap();
    let state = app_state(&work);
    let router = http::router(state.clone(), work.path().into());
    let admin = "test-admin";
    let now = crate::auth::now_ms();
    {
        let db = state.db.lock().unwrap();
        for (id, show, episode, added) in [
            (20, "Followed", 1, now - 9_000),
            (21, "Followed", 2, now - 9_000),
            (22, "Other", 1, now - 9_000),
        ] {
            add_video(&db, id, show, Some((1, episode)), added);
        }
    }
    call(&router, admin, "POST", "/api/media/20/watched", json!({})).await;
    let alerts = async || {
        let found = call(&router, admin, "GET", "/api/alerts", Value::Null).await;
        let ids = found["items"].as_array().unwrap().iter();
        (
            ids.map(|item| item["id"].as_i64().unwrap())
                .collect::<Vec<_>>(),
            found["now"].clone(),
        )
    };
    // Episodes that were there from the start are not news.
    assert!(alerts().await.0.is_empty());
    {
        let db = state.db.lock().unwrap();
        db.execute(
            "UPDATE progress SET updated = ? WHERE media_id = 20",
            [now - 5_000],
        )
        .unwrap();
        add_video(&db, 23, "Followed", Some((1, 3)), now - 1_000);
        add_video(&db, 24, "Other", Some((1, 2)), now - 1_000);
        db.execute_batch(&format!(
            "UPDATE media SET tmdb_id = 77 WHERE show_key = 'followed';
             INSERT INTO show_air VALUES (77, {now}, NULL, '{{\"date\":\"2027-01-05\",\"season\":1,\"episode\":4,\"name\":\"Next\"}}')"
        ))
        .unwrap();
    }
    let (ids, read) = alerts().await;
    assert_eq!(ids, [23]);
    let home = call(&router, admin, "GET", "/api/home", Value::Null).await;
    assert_eq!(home["newEpisodes"][0]["id"], 23);
    call(
        &router,
        admin,
        "POST",
        "/api/alerts/seen",
        json!({ "now": read }),
    )
    .await;
    assert!(alerts().await.0.is_empty());
    let calendar = call(&router, admin, "GET", "/api/upcoming", Value::Null).await;
    assert_eq!(calendar["items"][0]["title"], "Followed");
    assert_eq!(calendar["items"][0]["episode"], 4);
    assert_eq!(calendar["items"][0]["have"], false);
}

#[tokio::test]
async fn added_subtitles_play_like_the_ones_in_the_file() {
    let work = TempDir::new().unwrap();
    let router = app(&work);
    let admin = "test-admin";
    let text = "1\n00:00:01,000 --> 00:00:02,000\nHola\n";
    let body = json!({ "lang": "es", "name": "Mine", "text": text });
    let added = call(
        &router,
        admin,
        "POST",
        "/api/media/1/captions",
        body.clone(),
    )
    .await;
    let play = json!({"caps": {"containers": ["mp4"], "video": ["h264"], "audio": ["aac"]}});
    let offer = call(&router, admin, "POST", "/api/media/1/playback", play).await;
    let track = &offer["subtitles"][0];
    assert_eq!(
        (&track["index"], &track["lang"]),
        (&added["index"], &json!("es"))
    );
    let file = request(&router, "GET", track["url"].as_str().unwrap(), None, None).await;
    assert_eq!(file.status(), StatusCode::OK);
    let file = to_bytes(file.into_body(), 9999).await.unwrap();
    assert!(String::from_utf8_lossy(&file).contains("Hola"));

    let (viewer, _) = pair(&router, new_profile(&router).await).await;
    let refused = request(
        &router,
        "POST",
        "/api/media/1/captions",
        Some(&viewer),
        Some(body),
    );
    assert_eq!(refused.await.status(), StatusCode::FORBIDDEN);
    let path = format!("/api/media/1/captions/{}", added["index"]);
    // Another person's private library keeps its subtitles.
    let db = rusqlite::Connection::open(work.path().join("library.db")).unwrap();
    db.execute(
        "INSERT INTO libraries (name, path, owner_profile) VALUES ('Private', ?, 2)",
        [work.path().to_str().unwrap()],
    )
    .unwrap();
    let hidden = request(&router, "DELETE", &path, Some(admin), None).await;
    assert_eq!(hidden.status(), StatusCode::NOT_FOUND);
    db.execute("DELETE FROM libraries", []).unwrap();
    call(&router, admin, "DELETE", &path, Value::Null).await;
    let detail = call(&router, admin, "GET", "/api/media/1", Value::Null).await;
    assert_eq!(detail["subtitles"], json!([]));
    // The account's password never comes back.
    let account = json!({ "apiKey": "k", "username": "me", "password": "hidden" });
    call(&router, admin, "PUT", "/api/captions/provider", account).await;
    let saved = call(&router, admin, "GET", "/api/captions/provider", Value::Null).await;
    assert_eq!(saved, json!({ "ready": true, "username": "me" }));
}

#[tokio::test]
async fn a_room_keeps_everyone_at_the_same_place() {
    let work = TempDir::new().unwrap();
    let state = app_state(&work);
    let router = http::router(state.clone(), work.path().into());
    let admin = "test-admin";
    let guest_profile = new_profile(&router).await;
    let (guest, _) = pair(&router, guest_profile).await;
    let body = json!({ "mediaId": 1, "pos": 30, "paused": true });
    let room = call(&router, admin, "POST", "/api/together", body).await;
    let path = format!("/api/together/{}", room["code"].as_str().unwrap());
    let seen = call(
        &router,
        &guest,
        "GET",
        &format!("{path}?me=guest-player"),
        Value::Null,
    )
    .await;
    assert_eq!(
        (&seen["pos"], &seen["paused"]),
        (&json!(30.0), &json!(true))
    );
    assert_eq!(seen["members"].as_array().unwrap().len(), 1);
    let body = json!({ "pos": 50, "paused": false });
    call(&router, &guest, "PUT", &path, body).await;
    let seen = call(
        &router,
        admin,
        "GET",
        &format!("{path}?me=admin-player"),
        Value::Null,
    )
    .await;
    assert_eq!(seen["revision"], 2);
    assert!((50.0..52.0).contains(&seen["pos"].as_f64().unwrap()));
    assert_eq!(seen["members"].as_array().unwrap().len(), 2);
    // A profile that may not see the title cannot follow or steer the room.
    let hidden = json!({ "libraryIds": [] });
    call(
        &router,
        admin,
        "PUT",
        &format!("/api/profiles/{guest_profile}"),
        hidden,
    )
    .await;
    for (method, body) in [("GET", None), ("PUT", Some(json!({ "pos": 1 })))] {
        let refused = request(&router, method, &path, Some(&guest), body).await;
        assert_eq!(refused.status(), StatusCode::NOT_FOUND);
    }
    let gone = request(&router, "GET", "/api/together/NOPE", Some(admin), None).await;
    assert_eq!(gone.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn addons_list_describe_and_save_without_revealing_their_links() {
    use axum::{extract::Path, http::HeaderMap, response::IntoResponse, routing::get};
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    let film: Vec<u8> = (0..60_000_u32).map(|n| n as u8).collect();
    let hits = Arc::new(AtomicUsize::new(0));
    let serve = {
        let (film, hits) = (film.clone(), hits.clone());
        move |headers: HeaderMap| {
            let (film, hits) = (film.clone(), hits.clone());
            async move {
                let hit = hits.fetch_add(1, Ordering::SeqCst);
                let from: usize = headers
                    .get("range")
                    .and_then(|range| {
                        range
                            .to_str()
                            .ok()?
                            .strip_prefix("bytes=")?
                            .strip_suffix('-')?
                            .parse()
                            .ok()
                    })
                    .unwrap_or(0);
                // The first connection breaks partway through.
                let until = if hit == 0 { 20_000 } else { film.len() };
                let body = film[from..until].to_vec();
                let stream = async_stream::stream! {
                    yield Ok(body);
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    if until < 60_000 { yield Err(std::io::Error::other("cut")); }
                };
                let mut response = Response::builder()
                    .header("content-type", "video/mp4")
                    .header("content-length", film.len() - from);
                if from > 0 {
                    response = response.status(206).header(
                        "content-range",
                        format!("bytes {from}-{}/{}", film.len() - 1, film.len()),
                    );
                }
                response.body(Body::from_stream(stream)).unwrap()
            }
        }
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let site = format!("http://{}", listener.local_addr().unwrap());
    let upstream = Router::new()
        .route("/advancedsearch.php", get(|| async {
            axum::Json(json!({"response": {"docs": [{"identifier": "old_film", "title": "Old Film", "year": 1940}]}}))
        }))
        .route("/metadata/old_film", get(|| async {
            axum::Json(json!({"metadata": {"licenseurl": "http://creativecommons.org/publicdomain/mark/1.0/"},
                "files": [{"name": "old film.mp4", "size": "60000", "height": "480"}]}))
        }))
        .route("/download/old_film/{file}", get(serve))
        .route("/k=secret/{*path}", get({
            let site = site.clone();
            move |Path(path): Path<String>| async move {
                match path.as_str() {
                    "manifest.json" => axum::Json(json!({"id": "org.test", "name": "Test Films", "types": ["series"],
                        "resources": ["catalog", "meta", "stream"],
                        "catalogs": [{"type": "series", "id": "top", "name": "Top", "extra": [{"name": "search"}]}]})),
                    "catalog/series/top.json" | "catalog/series/top/search=a%2Fb.json" | "catalog/series/top/search=a/b.json" =>
                        axum::Json(json!({"metas": [{"id": "x:1", "type": "series", "name": "Show", "releaseInfo": "1999-2001"}]})),
                    "meta/series/x:1.json" => axum::Json(json!({"meta": {"name": "Show",
                        "videos": [{"id": "x:1:1:1", "season": 1, "episode": 1, "title": "Pilot"}]}})),
                    "stream/series/x:1:1:1.json" => axum::Json(json!({"streams": [{"infoHash": "aa"},
                        {"url": format!("{site}/private-key/pilot.mp4"), "title": "720p"}]})),
                    _ => return StatusCode::NOT_FOUND.into_response(),
                }
                .into_response()
            }
        }));
    tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });

    let work = TempDir::new().unwrap();
    let films = work.path().join("films");
    std::fs::create_dir(&films).unwrap();
    let state = app_state(&work);
    {
        let db = state.db.lock().unwrap();
        db.execute(
            "INSERT INTO libraries(id, name, path) VALUES (7, 'Films', ?)",
            [films.to_str().unwrap()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO devices (name, token_hash, created_at, profile_id) VALUES ('TV', ?, 1, 1)",
            [hex::encode(crate::auth::sha("tv-token"))],
        )
        .unwrap();
    }
    let router = http::router(state.clone(), work.path().into());
    let admin = Some("test-admin");
    let call = async |method: &str, path: &str, body: Option<Value>| {
        json_body(
            request(&router, method, path, admin, body).await,
            StatusCode::OK,
        )
        .await
    };
    let added = call(
        "POST",
        "/api/web/sources",
        Some(json!({"addon": "archive"})),
    )
    .await;
    let archive = added["id"].as_i64().unwrap();
    let again = request(
        &router,
        "POST",
        "/api/web/sources",
        admin,
        Some(json!({"addon": "archive"})),
    )
    .await;
    assert_eq!(again.status(), StatusCode::CONFLICT);
    state
        .db
        .lock()
        .unwrap()
        .execute("UPDATE webvideo_sources SET api = ?", [format!("{site}/")])
        .unwrap();
    let link = format!("{site}/k=secret/manifest.json");
    let addon = call("POST", "/api/web/sources", Some(json!({"addon": link}))).await["id"]
        .as_i64()
        .unwrap();

    let sources = call("GET", "/api/web/sources", None).await;
    assert_eq!(sources[0]["kind"], "archive");
    assert_eq!(sources[1]["kind"], "addon");
    assert!(sources[1].get("manifest").is_none() && sources[1].get("file").is_none());
    let seen = request(&router, "GET", "/api/web/sources", Some("tv-token"), None).await;
    let seen = json_body(seen, StatusCode::OK).await.to_string();
    assert!(seen.contains("Test Films") && !seen.contains("secret"));
    let refused = request(
        &router,
        "POST",
        "/api/web/sources",
        Some("tv-token"),
        Some(json!({"addon": "archive"})),
    );
    assert_eq!(refused.await.status(), StatusCode::FORBIDDEN);
    let refused = request(&router, "GET", "/api/web/saves", Some("tv-token"), None).await;
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);

    // A remote add-on: catalog, search, episodes and a video whose address stays on the server.
    assert_eq!(
        call("GET", &format!("/api/web/sources/{addon}/kinds"), None).await,
        json!(["Top · series"])
    );
    let shows = call(
        "GET",
        &format!("/api/web/sources/{addon}/items?page=0&cat="),
        None,
    )
    .await;
    assert_eq!(shows[0]["year"], 1999);
    let found = call(
        "GET",
        &format!("/api/web/search?q=a%2Fb&source={addon}"),
        None,
    )
    .await;
    assert_eq!(found[0]["id"], shows[0]["id"]);
    let show = call(
        "GET",
        &format!("/api/web/{}", shows[0]["id"].as_str().unwrap()),
        None,
    )
    .await;
    let pilot = &show["seasons"][0]["episodes"][0];
    assert_eq!(pilot["title"], "Show S01E01 Pilot");
    let pilot = call(
        "GET",
        &format!("/api/web/{}", pilot["id"].as_str().unwrap()),
        None,
    )
    .await;
    assert_eq!(
        (&pilot["skipped"], &pilot["servers"][0]["quality"]),
        (&json!(1), &json!("720p"))
    );
    assert!(!pilot.to_string().contains("private-key"));

    // The Internet Archive: save a film to a library through a broken connection.
    let films_found = call(
        "GET",
        &format!("/api/web/sources/{archive}/items?page=0&cat=Comedy"),
        None,
    )
    .await;
    let id = films_found[0]["id"].as_str().unwrap().to_owned();
    let film_page = call("GET", &format!("/api/web/{id}"), None).await;
    assert_eq!(film_page["license"], "Public domain");
    assert_eq!(film_page["servers"][0]["canSave"], true);
    let save = Some(json!({"server": 0, "library": 7}));
    call("POST", &format!("/api/web/{id}/save"), save.clone()).await;
    let target = films.join("Old Film (1940).mp4");
    let mut saves = Value::Null;
    for _ in 0..100 {
        saves = call("GET", "/api/web/saves", None).await;
        if saves[0]["state"] == "saved" || saves[0]["state"] == "failed" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(saves[0]["state"], "saved", "{saves}");
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    assert_eq!(std::fs::read(&target).unwrap(), film);
    assert_eq!(std::fs::read_dir(&films).unwrap().count(), 1);
    let movies = call("GET", "/api/movies", None).await;
    assert!(movies.to_string().contains("Old Film"));
    let repeat = request(&router, "POST", &format!("/api/web/{id}/save"), admin, save).await;
    assert_eq!(repeat.status(), StatusCode::BAD_REQUEST);
    call(
        "DELETE",
        &format!("/api/web/saves/{}", saves[0]["id"]),
        None,
    )
    .await;
    assert_eq!(call("GET", "/api/web/saves", None).await, json!([]));
}

#[tokio::test]
async fn a_film_is_copied_from_another_server_with_permission_only() {
    use axum::response::IntoResponse;
    use std::sync::atomic::{AtomicUsize, Ordering};
    // The server with the film. Its second answer arrives damaged and its third not at all.
    let there = TempDir::new().unwrap();
    let from = app_state(&there);
    let film: Vec<u8> = (0..20_000_000_u32).map(|n| (n % 251) as u8).collect();
    std::fs::write(there.path().join("test.mp4"), &film).unwrap();
    let source = http::router(from.clone(), there.path().into());
    let hits = std::sync::Arc::new(AtomicUsize::new(0));
    let served = source.clone().layer(axum::middleware::from_fn({
        let hits = hits.clone();
        move |req: Request<Body>, next: axum::middleware::Next| {
            let hits = hits.clone();
            async move {
                let hit = hits.fetch_add(1, Ordering::SeqCst);
                let answer = next.run(req).await;
                match hit {
                    1 => {
                        let (parts, body) = answer.into_parts();
                        let mut bytes = to_bytes(body, 9 << 20).await.unwrap().to_vec();
                        bytes[5] ^= 1;
                        Response::from_parts(parts, Body::from(bytes))
                    }
                    2 => StatusCode::BAD_GATEWAY.into_response(),
                    _ => answer,
                }
            }
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let site = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, served).await.unwrap() });

    // Copying is off until the admin allows it, and never for a child.
    let profile = new_profile(&source).await;
    let (guest, _) = pair(&source, profile).await;
    let ask = || request(&source, "GET", "/api/media/1/copy", Some(&guest), None);
    let set = async |body: Value| {
        let path = format!("/api/profiles/{profile}");
        let changed = request(&source, "PUT", &path, Some("test-admin"), Some(body)).await;
        json_body(changed, StatusCode::OK).await
    };
    assert_eq!(ask().await.status(), StatusCode::FORBIDDEN);
    assert_eq!(set(json!({"canCopy": true})).await["canCopy"], true);
    set(json!({"kids": true})).await;
    assert_eq!(ask().await.status(), StatusCode::FORBIDDEN);
    set(json!({"kids": false})).await;
    let me = request(&source, "GET", "/api/me", Some(&guest), None).await;
    assert_eq!(json_body(me, StatusCode::OK).await["canCopy"], true);
    let ticket = json_body(ask().await, StatusCode::OK).await;
    assert_eq!(ticket["name"], "The Fixture.mp4");
    let link = ticket["url"].as_str().unwrap().to_owned();
    // The link opens its own file as a copy, and nothing else.
    let status = async |url: String| request(&source, "GET", &url, None, None).await.status();
    assert_eq!(status(format!("{link}&block=0")).await, StatusCode::OK);
    let stream = link.replace("/copy/", "/stream/");
    assert_eq!(status(stream).await, StatusCode::UNAUTHORIZED);
    let other = link.replace("/copy/1?", "/copy/2?");
    assert_eq!(
        status(format!("{other}&block=0")).await,
        StatusCode::UNAUTHORIZED
    );

    let here = TempDir::new().unwrap();
    let films = here.path().join("films");
    std::fs::create_dir(&films).unwrap();
    let to = app_state(&here);
    to.db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO libraries(id, name, path) VALUES (7, 'Films', ?)",
            [films.to_str().unwrap()],
        )
        .unwrap();
    let target = http::router(to.clone(), here.path().into());
    let call = async |method: &str, path: &str, body: Option<Value>| {
        json_body(
            request(&target, method, path, Some("test-admin"), body).await,
            StatusCode::OK,
        )
        .await
    };
    let settled = async || {
        for _ in 0..400 {
            let saves = call("GET", "/api/web/saves", None).await;
            if matches!(saves[0]["state"].as_str(), Some("saved" | "failed")) {
                return saves[0].clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        panic!("the copy did not settle");
    };
    let mut wish = json!({"url": format!("{site}{link}"), "name": ticket["name"], "library": 7});
    // A new server needs the admin's agreement first.
    let first = call("POST", "/api/copies", Some(wish.clone())).await;
    assert_eq!(first, json!({"trust": site}));
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    wish["trust"] = json!(true);

    // Losing the permission stops it. Getting it back continues it.
    set(json!({"canCopy": false})).await;
    call("POST", "/api/copies", Some(wish.clone())).await;
    let stopped = settled().await;
    assert_eq!(
        (&stopped["state"], &stopped["canRetry"]),
        (&json!("failed"), &json!(true))
    );
    set(json!({"canCopy": true})).await;
    let retry = format!("/api/web/saves/{}/retry", stopped["id"]);
    call("POST", &retry, None).await;
    let saved = settled().await;
    assert_eq!(saved["state"], "saved", "{saved}");
    assert!(std::fs::read(films.join("The Fixture.mp4")).unwrap() == film);
    assert_eq!(std::fs::read_dir(&films).unwrap().count(), 1);
    // One refused, one damaged, one failed, and the three good blocks.
    assert_eq!(hits.load(Ordering::SeqCst), 6);
    assert_eq!(
        request(
            &target,
            "POST",
            "/api/copies",
            Some("test-admin"),
            Some(wish)
        )
        .await
        .status(),
        StatusCode::BAD_REQUEST
    );

    // After a restart, a copy goes on from the blocks that it already has.
    std::fs::remove_file(films.join("The Fixture.mp4")).unwrap();
    let folder = crate::scanner::stage(&to, 7).await.unwrap().folder;
    let block = request(&source, "GET", &format!("{link}&block=0"), None, None).await;
    let version = block.headers()["x-copy-version"]
        .to_str()
        .unwrap()
        .to_owned();
    to.db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO copies (id, key, url, name, library, folder, version) VALUES (90, 'k', ?, 'Again.mp4', 7, ?, ?)",
            params![
                format!("{site}{link}"),
                folder.to_str().unwrap(),
                version
            ],
        )
        .unwrap();
    std::fs::write(films.join(".copy-90.part"), &film[..(8 << 20) + 99]).unwrap();
    let id = call("GET", "/api/web/saves", None).await[0]["id"].clone();
    call("DELETE", &format!("/api/web/saves/{id}"), None).await;
    crate::copies::resume(&to).await.unwrap();
    let again = settled().await;
    assert_eq!(again["state"], "saved", "{again}");
    assert!(std::fs::read(films.join("Again.mp4")).unwrap() == film);
    assert_eq!(hits.load(Ordering::SeqCst), 8);

    // A copy that was named just before the server stopped is not fetched again.
    let half = async |id: i64, name: &str, bytes: Option<&[u8]>| {
        to.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO copies (id, key, url, name, library, folder, version) VALUES (?, ?, ?, ?, 7, ?, ?)",
                params![id, format!("k{id}"), format!("{site}{link}"), name, folder.to_str().unwrap(), version],
            )
            .unwrap();
        if let Some(bytes) = bytes {
            std::fs::write(films.join(format!(".copy-{id}.part")), bytes).unwrap();
        }
        crate::copies::queue(&to, id).await.unwrap();
        settled().await
    };
    assert_eq!(half(91, "Again.mp4", None).await["state"], "saved");
    assert_eq!(std::fs::read_dir(&films).unwrap().count(), 1);
    assert_eq!(hits.load(Ordering::SeqCst), 8);

    // The film became shorter than what is already here. Retry starts over.
    std::fs::write(there.path().join("test.mp4"), b"short").unwrap();
    let changed = half(92, "New.mp4", Some(&film[..16 << 20])).await;
    assert!(
        changed["error"].as_str().unwrap().contains("changed"),
        "{changed}"
    );
    let retry = format!("/api/web/saves/{}/retry", changed["id"]);
    call("POST", &retry, None).await;
    assert_eq!(settled().await["state"], "saved");
    assert_eq!(std::fs::read(films.join("New.mp4")).unwrap(), b"short");

    // A forgotten server gets no more requests.
    let before = hits.load(Ordering::SeqCst);
    call("PUT", "/api/copies/servers", Some(json!([]))).await;
    assert_eq!(half(93, "Late.mp4", None).await["state"], "failed");
    assert_eq!(hits.load(Ordering::SeqCst), before);
}

use std::{
    ffi::OsString,
    fs::{File, OpenOptions},
    future::Future,
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, atomic::Ordering},
};

use anyhow::{Context, Result};
use serde::Serialize;
use tokio::{net::TcpListener, task::JoinHandle};
use tokio_util::sync::CancellationToken;

use crate::{auth, db, http, playback};

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCapabilities {
    pub direct_play: bool,
    pub transcode: bool,
    pub writable_media: bool,
    pub dvr: bool,
    pub platform_helpers: bool,
    /// Profiles, settings, metadata, backup and the other administration that needs no special hardware.
    pub admin: bool,
    /// Public access: tunnels, DNS names, Tailscale, Pangolin and agent relays.
    pub exposure: bool,
}

impl HostCapabilities {
    pub const fn standalone() -> Self {
        Self {
            direct_play: true,
            transcode: true,
            writable_media: true,
            dvr: true,
            platform_helpers: true,
            admin: true,
            exposure: true,
        }
    }

    pub const fn local_only() -> Self {
        Self {
            direct_play: true,
            transcode: false,
            writable_media: false,
            dvr: false,
            platform_helpers: false,
            admin: true,
            exposure: false,
        }
    }

    /// A desktop host with FFmpeg converts files. Live TV there still goes to the player as it is.
    pub(crate) fn live_transcode(self) -> bool {
        self.transcode && !self.embedded()
    }

    pub(crate) fn embedded(self) -> bool {
        !self.platform_helpers
    }
}

pub struct ServerConfig {
    pub bind: Vec<SocketAddr>,
    pub db_path: PathBuf,
    pub data_dir: PathBuf,
    pub web_dir: PathBuf,
    pub media_root: String,
    pub hls_dir: PathBuf,
    pub admin_token: Option<String>,
    pub local_device_token: Option<String>,
    pub storage: Option<Arc<dyn crate::StorageProvider>>,
    pub recording_dir: Option<PathBuf>,
    pub ffmpeg: OsString,
    pub ffprobe: OsString,
    pub encoder: String,
    pub public_url: Option<String>,
    pub trust_proxy: bool,
    pub mdns: Option<String>,
    pub capabilities: HostCapabilities,
}

impl ServerConfig {
    /// Lets a desktop host convert video and read subtitles with the FFmpeg that is installed there.
    pub fn with_ffmpeg(mut self, ffmpeg: PathBuf, ffprobe: PathBuf) -> Self {
        self.ffmpeg = ffmpeg.into();
        self.ffprobe = ffprobe.into();
        self.encoder = "auto".into();
        self.capabilities.transcode = true;
        self
    }

    pub fn local(data_dir: PathBuf, web_dir: PathBuf, media_root: &Path) -> Self {
        Self {
            bind: vec![([127, 0, 0, 1], 0).into()],
            db_path: data_dir.join("library.db"),
            hls_dir: data_dir.join("cache"),
            data_dir,
            web_dir,
            media_root: media_root.to_string_lossy().into_owned(),
            admin_token: None,
            local_device_token: None,
            storage: None,
            recording_dir: None,
            ffmpeg: OsString::new(),
            ffprobe: OsString::new(),
            encoder: "off".into(),
            public_url: None,
            trust_proxy: false,
            mdns: None,
            capabilities: HostCapabilities::local_only(),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerStatus {
    pub address: SocketAddr,
    pub host_id: String,
    pub encoder: &'static str,
    pub capabilities: HostCapabilities,
    pub running: bool,
    pub lan: Option<LanStatus>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanStatus {
    pub address: SocketAddr,
    pub advertised: bool,
}

struct LanListener {
    status: LanStatus,
    stop: CancellationToken,
    task: JoinHandle<std::io::Result<()>>,
}

pub struct ServerHandle {
    status: ServerStatus,
    bootstrap_token: Option<String>,
    stop: CancellationToken,
    task: Option<JoinHandle<Result<()>>>,
    shared: http::Shared,
    web_dir: PathBuf,
    lan: Option<LanListener>,
}

impl ServerHandle {
    pub fn status(&self) -> ServerStatus {
        ServerStatus {
            running: self.task.as_ref().is_some_and(|task| !task.is_finished()),
            lan: self
                .lan
                .as_ref()
                .filter(|lan| !lan.task.is_finished())
                .map(|lan| lan.status.clone()),
            ..self.status.clone()
        }
    }

    pub fn take_bootstrap_token(&mut self) -> Option<String> {
        self.bootstrap_token.take()
    }

    pub async fn document_sources(&self) -> Result<Vec<String>> {
        anyhow::ensure!(
            self.shared.capabilities.embedded() && self.status().running,
            "start local hosting first"
        );
        http::with_db(self.shared.clone(), |db, _| {
            let mut query = db.prepare(
                "SELECT DISTINCT source FROM host_documents WHERE source LIKE 'content:%' ORDER BY source",
            )?;
            let sources = query.query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(sources)
        })
        .await
        .map_err(|_| anyhow::anyhow!("Saved document sources are unavailable"))
    }

    pub async fn refresh_documents(&self, source: String, name: String) -> Result<usize> {
        anyhow::ensure!(self.status().running, "the host is stopped");
        crate::scanner::refresh_documents(&self.shared, source, name)
            .await
            .map_err(|_| anyhow::anyhow!("Document inventory is unavailable"))
    }

    pub async fn add_webdav(
        &self,
        address: &str,
        username: String,
        password: String,
    ) -> Result<usize> {
        anyhow::ensure!(
            self.shared.capabilities.embedded() && self.status().running,
            "start local hosting first"
        );
        let _scan = self.shared.scan_lock.lock().await;
        let source = crate::host_webdav::WebDav::new(address, username, password)?;
        let key = source.key();
        let files =
            tokio::time::timeout(std::time::Duration::from_secs(12), source.list()).await??;
        let count =
            crate::scanner::apply_documents(&self.shared, key.clone(), "WebDAV".into(), files)
                .await
                .map_err(|_| anyhow::anyhow!("WebDAV inventory is unavailable"))?;
        self.shared.webdav.lock().unwrap().insert(key, source);
        Ok(count)
    }

    pub async fn enable_lan(&mut self, ip: Ipv4Addr, port: u16, name: &str) -> Result<LanStatus> {
        anyhow::ensure!(
            http::is_home_network(ip),
            "Select a private or Tailscale IPv4 interface"
        );
        self.start_lan((ip, port).into(), |address| {
            nerdflix_client::mdns::advertise(address, name)
                .ok()
                .map(|advertisement| Box::new(advertisement) as Box<dyn Send>)
        })
        .await
    }

    async fn start_lan(
        &mut self,
        bind: SocketAddr,
        advertise: impl FnOnce(SocketAddr) -> Option<Box<dyn Send>>,
    ) -> Result<LanStatus> {
        anyhow::ensure!(
            self.shared.capabilities.embedded() && self.status().running,
            "start local hosting first"
        );
        anyhow::ensure!(self.lan.is_none(), "stop the previous LAN listener first");
        let listener = TcpListener::bind(bind)
            .await
            .context("LAN port or address is unavailable")?;
        let address = listener.local_addr()?;
        let advertisement = advertise(address);
        let status = LanStatus {
            address,
            advertised: advertisement.is_some(),
        };
        let stop = self.stop.child_token();
        let shutdown = stop.clone();
        let router = crate::host_listener::protect(
            http::router(self.shared.clone(), self.web_dir.clone()),
            address,
            stop.clone(),
            true,
        );
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(async move {
                shutdown.cancelled().await;
                drop(advertisement);
            })
            .await
        });
        self.lan = Some(LanListener {
            status: status.clone(),
            stop,
            task,
        });
        Ok(status)
    }

    pub async fn disable_lan(&mut self) -> Result<()> {
        if let Some(lan) = self.lan.take() {
            lan.stop.cancel();
            lan.task.await??;
        }
        Ok(())
    }

    pub async fn stop(self) -> Result<()> {
        self.run_until(std::future::ready(())).await
    }

    pub async fn run_until(mut self, stop: impl Future<Output = ()>) -> Result<()> {
        let mut task = self.task.take().context("server already stopped")?;
        let result = tokio::select! {
            result = &mut task => result,
            _ = stop => {
                self.stop.cancel();
                task.await
            }
        };
        let lan = self.disable_lan().await;
        self.shared.db_closing.store(true, Ordering::Release);
        let _drained = self.shared.db_work.write().await;
        result?.and(lan)
    }
}

impl Drop for ServerHandle {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

// Keep the lock file in place. Removing its directory entry could let another
// process lock a different inode for the same database.
fn lock_database(path: &Path) -> Result<File> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let path = if path.exists() {
        dunce::canonicalize(path)?
    } else {
        dunce::canonicalize(parent)?.join(path.file_name().context("missing database name")?)
    };
    let mut lock_path = path.into_os_string();
    lock_path.push(".host-lock");
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)?;
    fs2::FileExt::try_lock_exclusive(&file).context("this database already has a Nerdflix host")?;
    Ok(file)
}

pub async fn start(mut config: ServerConfig) -> Result<ServerHandle> {
    let embedded = config.capabilities.embedded();
    if embedded {
        anyhow::ensure!(
            config.bind.iter().all(|addr| addr.ip().is_loopback()),
            "embedded control must bind to loopback"
        );
        std::fs::create_dir_all(&config.data_dir)?;
        if let Some(directory) = config.recording_dir.as_mut() {
            let media = std::fs::canonicalize(&config.media_root)
                .context("checking the read-only media root")?;
            let selected =
                std::fs::canonicalize(&directory).context("checking the recording destination")?;
            anyhow::ensure!(
                selected.is_dir() && !selected.starts_with(&media) && !media.starts_with(&selected),
                "choose a recording destination separate from the media folder"
            );
            tempfile::NamedTempFile::new_in(&selected)
                .context("the recording destination must be writable")?;
            *directory = selected;
        }
        config.capabilities.dvr = config.recording_dir.is_some();
    }
    let database_lock = lock_database(&config.db_path)?;
    let mut connection = db::open(&config.db_path).context("opening the Nerdflix database")?;
    let (auth, bootstrap_token) = auth::Auth::init(&mut connection, config.admin_token)?;
    let mut local_device_id = None;
    if let Some(credential) = config.local_device_token.filter(|value| !value.is_empty()) {
        anyhow::ensure!(
            embedded && !auth.is_root(&credential),
            "invalid local playback credential"
        );
        let hash = hex::encode(auth::sha(&credential));
        connection.execute(
            "INSERT OR IGNORE INTO devices (name,token_hash,created_at,profile_id,admin)
             VALUES ('This device',?1,?2,1,0)",
            rusqlite::params![hash, auth::now_ms()],
        )?;
        local_device_id = Some(connection.query_row(
            "SELECT id FROM devices WHERE token_hash=?1",
            [hash],
            |row| row.get::<_, i64>(0),
        )?);
    }

    let host_id = match db::setting(&connection, "hybrid_host_id")? {
        Some(id) => id,
        None => {
            let id = auth::token::<16>();
            db::set_setting(&connection, "hybrid_host_id", &id)?;
            id
        }
    };
    let listener = TcpListener::bind(config.bind.as_slice())
        .await
        .context("binding the HTTP listener")?;
    let address = listener.local_addr()?;
    if embedded {
        connection.execute_batch("CREATE TABLE IF NOT EXISTS host_documents (path TEXT PRIMARY KEY, source TEXT NOT NULL, provider_key TEXT NOT NULL)")?;
    }
    let mut playback = playback::Playback::new(config.ffmpeg, config.ffprobe, config.hls_dir)?;
    if config.capabilities.transcode {
        playback.detect_encoder(&config.encoder).await;
    }
    let status = ServerStatus {
        address,
        host_id: host_id.clone(),
        encoder: playback.encoder_name(),
        capabilities: config.capabilities,
        running: true,
        lan: None,
    };
    let state = Arc::new(http::AppState {
        db: Mutex::new(connection),
        db_work: Default::default(),
        db_closing: Default::default(),
        auth,
        host_id,
        storage: config.storage,
        webdav: Default::default(),
        tv_open: Default::default(),
        receivers: Default::default(),
        vpn: Default::default(),
        live_health: Default::default(),
        air_dates: Default::default(),
        screen: Default::default(),
        together: Default::default(),
        saves: Default::default(),
        capabilities: config.capabilities,
        media_root: config.media_root,
        recording_dir: config.recording_dir,
        local_device_id,
        data_dir: config.data_dir,
        scan_lock: Default::default(),
        scans: Default::default(),
        metadata_lock: Default::default(),
        recorder: Default::default(),
        extras: Default::default(),
        assets: Default::default(),
        agents: Default::default(),
        mounts: if embedded {
            Default::default()
        } else {
            crate::remotes::Mounts::from_env()
        },
        remote: Default::default(),
        direct: crate::direct::Runtime::new(config.web_dir.clone()),
        rip: Default::default(),
        playback,
        public_url: if embedded {
            Some(format!("http://{address}"))
        } else {
            config.public_url
        },
        port: address.port(),
        trust_proxy: !embedded && config.trust_proxy,
        limits: Default::default(),
        _database_lock: Some(database_lock),
    });

    let mdns = config.mdns.filter(|_| !embedded).and_then(|host| {
        match nerdflix_client::mdns::advertise(address, &host) {
            Ok(service) => {
                println!("mDNS enabled for {host} on port {}", address.port());
                Some(service)
            }
            Err(error) => {
                eprintln!("mDNS unavailable: {error}");
                None
            }
        }
    });
    let stop = CancellationToken::new();
    let shutdown = stop.clone();
    let shared = state.clone();
    let web_dir = config.web_dir.clone();
    let router = http::router(state.clone(), config.web_dir);
    let router = if embedded {
        crate::host_listener::protect(router, address, stop.clone(), false)
    } else {
        router
    };
    let task = tokio::spawn(async move {
        let background = if !embedded {
            Some(http::start_background(&state))
        } else if state.capabilities.dvr || state.capabilities.transcode {
            let recorder = if state.capabilities.dvr {
                crate::recordings::start(&state)
            } else {
                tokio::spawn(async {})
            };
            Some((recorder, vec![http::sweep_playback(&state)]))
        } else {
            None
        };
        let stopping_state = state.clone();
        let result = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            shutdown.cancelled().await;
            drop(mdns);
            stopping_state.agents.shutdown();
            stopping_state.recorder.stop();
            stopping_state.playback.stop_all();
            stopping_state.vpn.stop();
        })
        .await;
        state.recorder.stop();
        state.playback.stop_all();
        state.vpn.stop();
        if let Some((recorder, workers)) = background {
            for worker in &workers {
                worker.abort();
            }
            for worker in workers {
                let _ = worker.await;
            }
            recorder
                .await
                .context("waiting for the recording scheduler")?;
        }
        result?;
        Ok(())
    });
    Ok(ServerHandle {
        status,
        bootstrap_token,
        stop,
        task: Some(task),
        shared,
        web_dir,
        lan: None,
    })
}

#[cfg(test)]
#[tokio::test]
async fn hybrid_host_stops_listener() -> Result<()> {
    let fixture = tempfile::tempdir()?;
    let config =
        || ServerConfig::local(fixture.path().into(), fixture.path().into(), fixture.path());
    let host = start(config()).await?;
    let status = host.status();
    let url = format!("http://{}/api/health", status.address);
    assert!(reqwest::get(url).await?.status().is_success());
    assert!(start(config()).await.is_err());

    let worker_state = host.shared.clone();
    let (started, ready) = tokio::sync::oneshot::channel();
    let (release, finish) = std::sync::mpsc::channel();
    let worker = tokio::spawn(async move {
        http::with_db(worker_state, move |db, _| {
            started
                .send(())
                .map_err(|_| http::ApiError::internal("test cancelled"))?;
            finish.recv().map_err(http::ApiError::internal)?;
            db::set_setting(db, "fixture_shutdown_write", "committed")?;
            Ok(())
        })
        .await
        .expect("finish the pending database write")
    });
    ready.await?;

    let stopping = tokio::spawn(host.stop());
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while tokio::net::TcpStream::connect(status.address).await.is_ok() {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    assert!(
        !stopping.is_finished(),
        "pending database work must finish before Stop"
    );
    assert!(
        start(config()).await.is_err(),
        "pending database work still owns the database"
    );
    release.send(())?;
    worker.await?;
    stopping.await??;
    let replacement = start(config()).await?;
    assert_eq!(replacement.status().host_id, status.host_id);
    let committed = http::with_db(replacement.shared.clone(), |db, _| {
        Ok(db::setting(db, "fixture_shutdown_write")?)
    })
    .await
    .expect("read the completed write");
    assert_eq!(committed.as_deref(), Some("committed"));
    replacement.stop().await
}
#[cfg(test)]
#[tokio::test]
async fn hybrid_lan_withdraws() -> Result<()> {
    use std::sync::atomic::{AtomicBool, Ordering};
    struct Registration(Arc<AtomicBool>);
    impl Drop for Registration {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }

    let work = tempfile::tempdir()?;
    let mut config = ServerConfig::local(work.path().into(), work.path().into(), work.path());
    config.admin_token = Some("isolated-admin".into());
    let mut host = start(config).await?;
    let announced = Arc::new(AtomicBool::new(false));
    let local = host.status().address;
    let lan = host
        .start_lan(([127, 0, 0, 1], 0).into(), |_| {
            announced.store(true, Ordering::SeqCst);
            Some(Box::new(Registration(announced.clone())))
        })
        .await?;
    assert!(announced.load(Ordering::SeqCst));
    let client = reqwest::Client::new();
    let base = format!("http://{}", lan.address);
    assert!(
        client
            .get(format!("{base}/api/health"))
            .send()
            .await?
            .status()
            .is_success()
    );
    assert_eq!(
        client
            .get(format!("{base}/api/me"))
            .bearer_auth("isolated-admin")
            .send()
            .await?
            .status(),
        reqwest::StatusCode::FORBIDDEN
    );
    host.disable_lan().await?;
    assert!(!announced.load(Ordering::SeqCst));
    assert!(tokio::net::TcpStream::connect(lan.address).await.is_err());
    assert!(
        client
            .get(format!("http://{local}/api/health"))
            .send()
            .await?
            .status()
            .is_success()
    );
    host.stop().await
}

#[tokio::test]
async fn hybrid_capability_fixture() -> Result<()> {
    use axum::{Router, body::Body, http::StatusCode, response::Response};
    let dav = TcpListener::bind("127.0.0.1:0").await?;
    let dav_addr = dav.local_addr()?;
    let upstream = tokio::spawn(async move {
        axum::serve(dav, Router::new().fallback(|request: axum::extract::Request| async move {
            if request.method().as_str() == "PROPFIND" && request.uri().path() == "/films/" {
                let xml = r#"<multistatus xmlns="DAV:"><response><href>/films/example.mp4</href><propstat><prop><getcontentlength>8</getcontentlength></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>"#;
                return Response::builder().status(StatusCode::MULTI_STATUS).body(Body::from(xml)).unwrap();
            }
            if request.uri().path() == "/films/example.mp4"
                && request.headers().get("range").is_some_and(|range| range == "bytes=2-4")
            {
                return Response::builder().status(StatusCode::PARTIAL_CONTENT)
                    .header("content-range", "bytes 2-4/8").header("content-length", "3")
                    .body(Body::from("234")).unwrap();
            }
            Response::builder().status(StatusCode::NOT_FOUND).body(Body::empty()).unwrap()
        })).await
    });
    let fixture = tempfile::tempdir()?;
    let mut config =
        ServerConfig::local(fixture.path().into(), fixture.path().into(), fixture.path());
    config.admin_token = Some("fixture-admin".into());
    config.local_device_token = Some("fixture-viewer".into());
    let host = start(config).await?;
    assert!(!host.status().capabilities.transcode);
    assert!(!host.status().capabilities.writable_media);
    assert_eq!(
        host.add_webdav(
            &format!("http://{dav_addr}/films/"),
            String::new(),
            String::new()
        )
        .await?,
        1
    );
    let base = format!("http://{}", host.status().address);
    let client = reqwest::Client::new();
    let recordings = client
        .post(format!("{base}/api/recordings"))
        .bearer_auth("fixture-admin")
        .json(&serde_json::json!({}))
        .send()
        .await?;
    assert_eq!(recordings.status(), StatusCode::FORBIDDEN);
    let playback: serde_json::Value = client
        .post(format!("{base}/api/media/1/playback"))
        .bearer_auth("fixture-viewer")
        .json(&serde_json::json!({}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(playback["mode"], "direct");
    let range = client
        .get(format!("{base}{}", playback["url"].as_str().unwrap()))
        .header("range", "bytes=2-4")
        .send()
        .await?;
    assert_eq!(range.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(range.text().await?, "234");
    upstream.abort();
    host.stop().await
}

/// A PC with FFmpeg converts what a guest's player cannot read, and serves its subtitles.
#[tokio::test]
async fn desktop_host_with_ffmpeg_converts_for_lan_guests() -> Result<()> {
    use serde_json::{Value, json};
    let fixture = tempfile::tempdir()?;
    let media = fixture.path().join("media");
    let data = fixture.path().join("data");
    std::fs::create_dir(&media)?;
    std::fs::create_dir(&data)?;
    let srt = fixture.path().join("in.srt");
    std::fs::write(&srt, "1\n00:00:00,000 --> 00:00:02,000\nHello\n")?;
    let made = std::process::Command::new("ffmpeg")
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=s=64x64:d=3",
            "-i",
        ])
        .arg(&srt)
        .args(["-c:v", "mpeg4", "-c:s", "srt"])
        .arg(media.join("Old Film (1999).mkv"))
        .status()?;
    anyhow::ensure!(made.success());
    let mut config = ServerConfig::local(data, fixture.path().into(), &media)
        .with_ffmpeg("ffmpeg".into(), "ffprobe".into());
    config.encoder = "off".into();
    config.admin_token = Some("fixture-admin".into());
    config.local_device_token = Some("fixture-viewer".into());
    let mut host = start(config).await?;
    let lan = host.start_lan(([127, 0, 0, 1], 0).into(), |_| None).await?;
    let client = reqwest::Client::builder().no_proxy().build()?;
    let local = format!("http://{}", host.status().address);
    let guest = format!("http://{}", lan.address);
    let scan = client.post(format!("{local}/api/scan"));
    scan.bearer_auth("fixture-admin")
        .json(&json!({}))
        .send()
        .await?
        .error_for_status()?;
    let offer: Value = client
        .post(format!("{guest}/api/media/1/playback"))
        .bearer_auth("fixture-viewer")
        .json(&json!({}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(offer["mode"], "hls", "{offer}");
    let get = async |url: &Value| -> Result<String> {
        let response = client.get(format!("{guest}{}", url.as_str().unwrap()));
        Ok(response.send().await?.error_for_status()?.text().await?)
    };
    assert!(get(&offer["url"]).await?.starts_with("#EXTM3U"));
    assert!(get(&offer["subtitles"][0]["url"]).await?.contains("Hello"));
    host.stop().await
}

/// A player opens its next range before it has closed the last one, so a seek needs a second connection.
#[tokio::test]
async fn lan_client_can_seek_while_a_stream_is_open() -> Result<()> {
    use serde_json::{Value, json};
    let fixture = tempfile::tempdir()?;
    let media = fixture.path().join("media");
    let data = fixture.path().join("data");
    std::fs::create_dir(&media)?;
    std::fs::create_dir(&data)?;
    File::create(media.join("Long Film (2001).mp4"))?.set_len(60_000_000)?;
    let mut config = ServerConfig::local(data, fixture.path().into(), &media);
    config.admin_token = Some("fixture-admin".into());
    let mut host = start(config).await?;
    let lan = host.start_lan(([127, 0, 0, 1], 0).into(), |_| None).await?;
    let client = reqwest::Client::builder().no_proxy().build()?;
    let local = format!("http://{}", host.status().address);
    client
        .post(format!("{local}/api/scan"))
        .bearer_auth("fixture-admin")
        .json(&json!({}))
        .send()
        .await?
        .error_for_status()?;
    let offer: Value = client
        .post(format!("{local}/api/media/1/playback"))
        .bearer_auth("fixture-admin")
        .json(&json!({}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let url = format!("http://{}{}", lan.address, offer["url"].as_str().unwrap());
    let range = |range: &'static str| client.get(&url).header("range", range).send();
    let playing = range("bytes=0-").await?;
    let seek = range("bytes=50000000-").await?;
    assert_eq!(playing.status(), reqwest::StatusCode::PARTIAL_CONTENT);
    assert_eq!(seek.status(), reqwest::StatusCode::PARTIAL_CONTENT);
    drop((playing, seek));
    host.stop().await
}

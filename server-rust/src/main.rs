mod account;
mod admin;
mod agents;
mod assets;
mod auth;
mod backup;
mod books;
mod catalog;
mod content;
mod db;
mod direct;
mod extras;
mod file_ops;
mod http;
mod lists;
mod live;
mod markers;
mod metadata;
mod network;
mod playback;
mod podcasts;
mod recordings;
mod relay;
mod remote_access;
mod remotes;
mod ripping;
mod scanner;
mod static_web;
#[cfg(test)]
mod tests;
mod tv;
mod webhooks;

use std::{
    env,
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex},
};

use anyhow::{Context, Result};
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> Result<()> {
    let port = env::var("PORT").unwrap_or_else(|_| "8080".into());
    let address = env::var("BIND").unwrap_or_else(|_| "0.0.0.0".into());
    if env::args().nth(1).as_deref() == Some("--mdns-only") {
        return announce_published_port(&address, &port).await;
    }
    let web_dir = env::var_os("WEB_DIR").map_or_else(
        || {
            if cfg!(windows) {
                PathBuf::from("web")
            } else {
                PathBuf::from("/web")
            }
        },
        PathBuf::from,
    );
    let db_path = env::var_os("DB_PATH").map_or_else(|| PathBuf::from("library.db"), PathBuf::from);
    let mut connection = db::open(&db_path).context("opening the Nerdflix database")?;
    let (auth, first_run_token) = auth::Auth::init(&mut connection, env::var("ADMIN_TOKEN").ok())?;
    if let Some(token) = first_run_token {
        println!(
            "FIRST RUN: admin token (shown once, sign in with it, then pair devices): {token}"
        );
    }
    let listener = TcpListener::bind(format!("{address}:{port}"))
        .await
        .context("binding the HTTP listener")?;
    let local = listener.local_addr()?;
    let mut playback = playback::Playback::new(
        env::var_os("FFMPEG").unwrap_or_else(|| "ffmpeg".into()),
        env::var_os("FFPROBE").unwrap_or_else(|| "ffprobe".into()),
        env::var_os("HLS_DIR")
            .filter(|dir| !dir.is_empty())
            .map_or_else(env::temp_dir, PathBuf::from),
    )?;
    playback
        .detect_encoder(&env::var("HW_ENCODER").unwrap_or_else(|_| "auto".into()))
        .await;
    println!("video encoder for transcoding: {}", playback.encoder_name());
    let state = Arc::new(http::AppState {
        db: Mutex::new(connection),
        auth,
        media_root: env::var("MEDIA_ROOT").unwrap_or_else(|_| "/media".into()),
        data_dir: env::var_os("DATA_DIR").map_or_else(|| PathBuf::from("data"), PathBuf::from),
        scan_lock: tokio::sync::Mutex::new(()),
        scans: Default::default(),
        metadata_lock: tokio::sync::Mutex::new(()),
        recorder: recordings::Recorder::default(),
        extras: extras::Runtime::default(),
        assets: assets::Builder::default(),
        agents: agents::Hub::default(),
        mounts: remotes::Mounts::from_env(),
        remote: remote_access::Runtime::default(),
        direct: direct::Runtime::new(web_dir.clone()),
        rip: ripping::Rip::default(),
        playback,
        public_url: env::var("PUBLIC_URL")
            .ok()
            .filter(|value| !value.is_empty()),
        port: local.port(),
        trust_proxy: env::var("TRUST_PROXY").as_deref() == Ok("1"),
        limits: Mutex::new(http::Limits::default()),
    });
    let recorder = http::start_background(&state);
    let _mdns = if env::var("MDNS").as_deref() == Ok("1") {
        let host = env::var("MDNS_HOST").unwrap_or_else(|_| "nerdflix".into());
        match nerdflix_client::mdns::advertise(local, &host) {
            Ok(service) => {
                println!("mDNS enabled for {host} on port {}", local.port());
                Some(service)
            }
            Err(e) => {
                eprintln!("mDNS unavailable: {e}");
                None
            }
        }
    } else {
        None
    };
    println!("Nerdflix listening on {local}");
    let shutdown_state = Arc::clone(&state);
    let result = axum::serve(
        listener,
        http::router(Arc::clone(&state), web_dir)
            .into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown().await;
        shutdown_state.agents.shutdown();
        shutdown_state.recorder.stop();
    })
    .await;
    state.recorder.stop();
    recorder
        .await
        .context("waiting for the recording scheduler")?;
    result?;
    Ok(())
}

async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {},
                _ = terminate.recv() => {},
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

// A bridge container cannot publish DNS-SD records on the host's LAN. Run this
// helper on the host network, without opening any HTTP listener or database.
async fn announce_published_port(address: &str, port: &str) -> Result<()> {
    use std::{net::Ipv4Addr, time::Duration};
    let ip: Ipv4Addr = address
        .parse()
        .context("BIND must be a LAN IPv4 address or 0.0.0.0")?;
    anyhow::ensure!(
        ip.is_private() || ip.is_unspecified(),
        "Refusing to announce a non-LAN listener"
    );
    let port: u16 = port.parse()?;
    anyhow::ensure!(port != 0, "PORT must be the published HTTP port");
    let host = env::var("MDNS_HOST").unwrap_or_else(|_| "nerdflix".into());
    let check = if ip.is_unspecified() {
        Ipv4Addr::LOCALHOST
    } else {
        ip
    };
    let url = format!("http://{check}:{port}/api/health");
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(2))
        .build()?;
    let mut ad = None;
    let mut tick = tokio::time::interval(Duration::from_secs(5));
    let stop = shutdown();
    tokio::pin!(stop);
    loop {
        tokio::select! {
            _ = &mut stop => return Ok(()),
            _ = tick.tick() => {
                let healthy = match client.get(&url).send().await {
                    Ok(r) if r.status().is_success() => r.json::<serde_json::Value>().await.is_ok_and(|v| v["ok"] == true),
                    _ => false,
                };
                if healthy && ad.is_none() {
                    ad = Some(nerdflix_client::mdns::advertise((ip, port).into(), &host)
                        .map_err(anyhow::Error::msg)?);
                    println!("mDNS enabled for {host} on port {port}");
                } else if !healthy && ad.take().is_some() {
                    eprintln!("Withdrawing mDNS while the published server is unavailable");
                }
            }
        }
    }
}

use std::{env, path::PathBuf};

use anyhow::{Context, Result};
use nerdflix_server::{HostCapabilities, ServerConfig};

#[tokio::main]
async fn main() -> Result<()> {
    let port = env::var("PORT").unwrap_or_else(|_| "8080".into());
    let address = env::var("BIND").unwrap_or_else(|_| "0.0.0.0".into());
    if env::args().nth(1).as_deref() == Some("--mdns-only") {
        return announce_published_port(&address, &port).await;
    }
    let bind = tokio::net::lookup_host(format!("{address}:{port}"))
        .await?
        .collect();
    let config = ServerConfig {
        bind,
        web_dir: env::var_os("WEB_DIR").map_or_else(
            || PathBuf::from(if cfg!(windows) { "web" } else { "/web" }),
            PathBuf::from,
        ),
        db_path: env::var_os("DB_PATH").map_or_else(|| "library.db".into(), PathBuf::from),
        data_dir: env::var_os("DATA_DIR").map_or_else(|| "data".into(), PathBuf::from),
        media_root: env::var("MEDIA_ROOT").unwrap_or_else(|_| "/media".into()),
        hls_dir: env::var_os("HLS_DIR")
            .filter(|dir| !dir.is_empty())
            .map_or_else(env::temp_dir, PathBuf::from),
        admin_token: env::var("ADMIN_TOKEN").ok(),
        local_device_token: None,
        storage: None,
        recording_dir: None,
        ffmpeg: env::var_os("FFMPEG").unwrap_or_else(|| "ffmpeg".into()),
        ffprobe: env::var_os("FFPROBE").unwrap_or_else(|| "ffprobe".into()),
        encoder: env::var("HW_ENCODER").unwrap_or_else(|_| "auto".into()),
        public_url: env::var("PUBLIC_URL")
            .ok()
            .filter(|value| !value.is_empty()),
        trust_proxy: env::var("TRUST_PROXY").as_deref() == Ok("1"),
        mdns: (env::var("MDNS").as_deref() == Ok("1"))
            .then(|| env::var("MDNS_HOST").unwrap_or_else(|_| "nerdflix".into())),
        capabilities: HostCapabilities::standalone(),
    };
    let mut host = nerdflix_server::start(config).await?;
    if let Some(token) = host.take_bootstrap_token() {
        println!(
            "FIRST RUN: admin token (shown once, sign in with it, then pair devices): {token}"
        );
    }
    println!("video encoder for transcoding: {}", host.status().encoder);
    println!("Nerdflix listening on {}", host.status().address);
    host.run_until(shutdown()).await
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

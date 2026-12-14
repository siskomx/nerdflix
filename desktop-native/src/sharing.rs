mod folder;

use std::{
    path::PathBuf,
    sync::{Arc, LazyLock},
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use nerdflix_client::{AgentJob, http_origin, pick_endpoint};
use regex::Regex;
use reqwest::{Body, Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use tokio::{process::Command, sync::Semaphore, task::JoinSet};
use tokio_util::io::ReaderStream;

#[derive(Deserialize)]
pub struct Config {
    server: String,
    #[serde(default)]
    alt: Vec<String>,
    hdhr: Option<String>,
    tuner_stream_port: Option<u16>,
    #[serde(default)]
    folders: Vec<folder::Folder>,
    ffmpeg: Option<PathBuf>,
    encoder: Option<String>,
    kbps: Option<u32>,
    max_streams: Option<usize>,
}

#[derive(Default, Serialize)]
struct Meta {
    #[serde(skip_serializing_if = "Option::is_none")]
    length: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    range: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    modified: Option<String>,
}

struct Reply {
    status: u16,
    content_type: &'static str,
    meta: Meta,
    body: Body,
}

impl Reply {
    fn bytes(status: u16, content_type: &'static str, bytes: impl Into<Vec<u8>>) -> Self {
        let bytes = bytes.into();
        Self {
            status,
            content_type,
            meta: Meta {
                length: Some(bytes.len() as u64),
                ..Meta::default()
            },
            body: bytes.into(),
        }
    }
}

struct Agent {
    client: Client,
    config: Config,
    token: String,
    streams: Semaphore,
}

pub async fn run(
    client: Client,
    config: Config,
    token: String,
    notify: impl Fn(&str) + Send + Sync,
) -> Result<()> {
    let mut current = http_origin(&config.server).context("invalid sharing server")?;
    let mut endpoints = vec![current.clone()];
    endpoints.extend(config.alt.iter().filter_map(|s| http_origin(s)));
    if let Some(hdhr) = &config.hdhr {
        ensure!(http_origin(hdhr).is_some(), "invalid tuner address");
    }
    let max = config.max_streams.unwrap_or(2);
    ensure!(max <= Semaphore::MAX_PERMITS, "invalid stream limit");
    let agent = Arc::new(Agent {
        client,
        config,
        token,
        streams: Semaphore::new(max),
    });

    let mut jobs = JoinSet::new();
    let mut retry = Duration::from_secs(2);
    let mut online = false;
    loop {
        while jobs.try_join_next().is_some() {}
        let result = agent
            .client
            .get(format!("{current}/api/agent/poll"))
            .bearer_auth(&agent.token)
            .timeout(Duration::from_secs(45))
            .send()
            .await;
        let rejected = result
            .as_ref()
            .is_ok_and(|r| r.status() == StatusCode::UNAUTHORIZED);
        if let Ok(response) = result
            && response.status().is_success()
        {
            if !online {
                notify("Sharing agent connected.");
                online = true;
            }
            retry = Duration::from_secs(2);
            if response.status() == StatusCode::OK {
                match response.json::<AgentJob>().await {
                    Ok(job) => {
                        let base = current.clone();
                        let agent = agent.clone();
                        jobs.spawn(async move { agent.handle(&base, &job).await });
                    }
                    Err(_) => tokio::time::sleep(retry).await,
                }
            }
            continue;
        }
        if !rejected
            && let Some(next) = pick_endpoint(&endpoints, Duration::from_millis(2500), |base| {
                let client = &agent.client;
                async move {
                    match client.get(format!("{base}/api/health")).send().await {
                        Ok(r) if r.status().is_success() => r
                            .json::<serde_json::Value>()
                            .await
                            .is_ok_and(|v| v["ok"] == true),
                        _ => false,
                    }
                }
            })
            .await
            && next != current
        {
            endpoints.retain(|address| address != &next);
            endpoints.insert(0, next.clone());
            current = next;
            retry = Duration::from_secs(2);
            continue;
        }
        if online || retry == Duration::from_secs(2) {
            notify(if rejected {
                "The server did not accept the sharing key."
            } else {
                "Cannot reach the sharing server."
            });
        }
        online = false;
        tokio::time::sleep(retry).await;
        retry = (retry * 2).min(Duration::from_secs(30));
    }
}

impl Agent {
    async fn push(&self, base: &str, job: &AgentJob, mut reply: Reply) -> Result<()> {
        // Even fixed-length HEAD metadata describes the GET representation.
        if job.method == "HEAD" {
            reply.body = Body::from(Vec::new());
        }
        let mut url = Url::parse(base)?;
        url.path_segments_mut()
            .map_err(|_| anyhow::anyhow!("invalid sharing address"))?
            .clear()
            .extend(["api", "agent", "jobs", &job.id]);
        let response = self
            .client
            .post(url)
            .bearer_auth(&self.token)
            .header("content-type", "application/octet-stream")
            .header("x-status", reply.status)
            .header("x-type", reply.content_type)
            .header("x-meta", serde_json::to_string(&reply.meta)?)
            .body(reply.body)
            .send()
            .await?;
        ensure!(
            response.status().is_success(),
            "server refused the sharing reply"
        );
        Ok(())
    }

    async fn handle(&self, base: &str, job: &AgentJob) {
        if self.respond(base, job).await.is_err() {
            let _ = self
                .push(
                    base,
                    job,
                    Reply::bytes(502, "text/plain", "device unreachable"),
                )
                .await;
        }
    }

    async fn respond(&self, base: &str, job: &AgentJob) -> Result<()> {
        static STREAM: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^/hdhr/auto/v([0-9]{1,4}(?:\.[0-9]{1,3})?)$").unwrap());
        let reply = if job.path.starts_with("/fs/") {
            folder::serve(&self.config.folders, job).await
        } else if let Some(channel) = STREAM.captures(&job.path) {
            let Ok(_permit) = self.streams.try_acquire() else {
                return self
                    .push(
                        base,
                        job,
                        Reply::bytes(503, "text/plain", "all tuners busy"),
                    )
                    .await;
            };
            let tuner = self.config.hdhr.as_deref().context("no tuner configured")?;
            let mut url = Url::parse(tuner)?;
            url.set_scheme("http")
                .map_err(|_| anyhow::anyhow!("invalid tuner protocol"))?;
            url.set_port(Some(self.config.tuner_stream_port.unwrap_or(5004)))
                .map_err(|_| anyhow::anyhow!("invalid tuner port"))?;
            url.set_query(None);
            url.set_fragment(None);
            url.set_path(&format!("/auto/v{}", &channel[1]));
            let ffmpeg = self
                .config
                .ffmpeg
                .clone()
                .or_else(|| crate::helpers::Helper::Ffmpeg.path().ok())
                .unwrap_or_else(|| PathBuf::from("ffmpeg"));
            let mut child = Command::new(ffmpeg)
                .args(transcode_args(
                    url.as_str(),
                    self.config.encoder.as_deref().unwrap_or("libx264"),
                    self.config.kbps.unwrap_or(3000),
                ))
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .kill_on_drop(true)
                .spawn()?;
            let stream = ReaderStream::new(child.stdout.take().context("missing FFmpeg output")?);
            let result = self
                .push(
                    base,
                    job,
                    Reply {
                        status: 200,
                        content_type: "video/mp2t",
                        meta: Meta::default(),
                        body: Body::wrap_stream(stream),
                    },
                )
                .await;
            let _ = child.kill().await;
            return result;
        } else if matches!(
            job.path.as_str(),
            "/hdhr/discover.json" | "/hdhr/lineup.json" | "/hdhr/lineup_status.json"
        ) {
            let tuner = self.config.hdhr.as_deref().context("no tuner configured")?;
            let response = self
                .client
                .get(format!("{}{}", tuner.trim_end_matches('/'), &job.path[5..]))
                .timeout(Duration::from_secs(8))
                .send()
                .await?;
            Reply::bytes(
                response.status().as_u16(),
                "application/json",
                response.bytes().await?.to_vec(),
            )
        } else {
            Reply::bytes(404, "text/plain", "not found")
        };
        self.push(base, job, reply).await
    }
}

fn transcode_args(url: &str, encoder: &str, kbps: u32) -> Vec<String> {
    let mut args = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-fflags",
        "+genpts+discardcorrupt",
        "-rw_timeout",
        "15000000",
        "-i",
        url,
        "-map",
        "0:v:0?",
        "-map",
        "0:a:0?",
        "-sn",
        "-dn",
        "-vf",
        r"yadif,scale=-2:min(720\,ih)",
        "-c:v",
        encoder,
    ]
    .map(String::from)
    .to_vec();
    if encoder == "libx264" {
        args.extend(["-preset", "veryfast", "-tune", "zerolatency"].map(String::from));
    }
    let kbps = u64::from(kbps);
    args.extend(
        [
            "-b:v",
            &format!("{kbps}k"),
            "-maxrate",
            &format!("{}k", (kbps * 12 + 5) / 10),
            "-bufsize",
            &format!("{}k", kbps * 2),
            "-g",
            "60",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-ac",
            "2",
            "-f",
            "mpegts",
            "pipe:1",
        ]
        .map(String::from),
    );
    args
}

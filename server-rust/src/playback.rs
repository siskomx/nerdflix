use std::{
    collections::HashMap,
    ffi::{OsStr, OsString},
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant, UNIX_EPOCH},
};

use axum::{
    Extension, Json,
    body::Body,
    extract::{Path as RoutePath, Query, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt},
    process::{Child, Command},
    time::{sleep, timeout},
};

use crate::{
    auth::{Auth, Principal, Role, now_ms},
    catalog::visible_content,
    db::{rows, set_setting, setting},
    http::{Access, Api, ApiError, ApiResult, Shared, bearer, file_stream, ok, with_db},
};

const TTL: Duration = Duration::from_secs(120);
const TONEMAP: &str = "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p";

pub struct Playback {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    activity: Mutex<ActivityLedger>,
    ffmpeg: OsString,
    ffprobe: OsString,
    dir: PathBuf,
    encoder: Encoder,
    vaapi_device: String,
    recording_tuners: Arc<Mutex<HashMap<i64, usize>>>,
}

pub struct TunerLease {
    source: i64,
    counts: Arc<Mutex<HashMap<i64, usize>>>,
}

impl Drop for TunerLease {
    fn drop(&mut self) {
        let mut counts = self.counts.lock().unwrap();
        if let Some(count) = counts.get_mut(&self.source) {
            *count -= 1;
            if *count == 0 {
                counts.remove(&self.source);
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Encoder {
    Software,
    Nvenc,
    Qsv,
    Vaapi,
    Amf,
}

impl Encoder {
    fn name(self) -> &'static str {
        match self {
            Self::Software => "libx264",
            Self::Nvenc => "h264_nvenc",
            Self::Qsv => "h264_qsv",
            Self::Vaapi => "h264_vaapi",
            Self::Amf => "h264_amf",
        }
    }

    fn init(self, command: &mut Command, device: &str) {
        if self == Self::Vaapi {
            command.args([
                "-init_hw_device",
                &format!("vaapi=va:{device}"),
                "-filter_hw_device",
                "va",
            ]);
        }
    }

    fn args(self) -> &'static [&'static str] {
        match self {
            Self::Software => &[
                "-preset",
                "veryfast",
                "-profile:v",
                "high",
                "-level",
                "4.1",
                "-pix_fmt",
                "yuv420p",
            ],
            Self::Nvenc => &["-preset", "p4", "-profile:v", "high", "-pix_fmt", "yuv420p"],
            Self::Qsv => &["-preset", "medium", "-pix_fmt", "nv12"],
            Self::Vaapi => &["-profile:v", "high", "-qp", "24"],
            Self::Amf => &["-quality", "balanced", "-pix_fmt", "yuv420p"],
        }
    }
}

const VAAPI_UPLOAD: &str = "format=nv12,hwupload";

struct Session {
    child: Mutex<Child>,
    cancelled: AtomicBool,
    dir: tempfile::TempDir,
    touched: Mutex<Instant>,
    source: Option<i64>,
    live: Option<Arc<Mutex<LiveInfo>>>,
    _relay: Option<crate::relay::Relay>,
    web_profile: Option<i64>,
    device: OnceLock<i64>,
    /// The profile that is playing this, and whether it is video.
    viewer: OnceLock<(i64, bool)>,
}

impl Session {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        let _ = self.child.lock().unwrap().start_kill();
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

#[derive(Default)]
struct LiveInfo {
    tracks: Vec<Value>,
    subtitles: Vec<Value>,
    duration: Option<f64>,
    busy: bool,
}

pub struct LiveOptions {
    pub source: i64,
    pub maximum: usize,
    pub audio: Option<i64>,
    pub subtitle: Option<i64>,
}

#[derive(Clone, Copy)]
struct WebOptions {
    profile: i64,
    start: f64,
    copy: bool,
}

struct PendingStream<'a> {
    playback: &'a Playback,
    id: &'a str,
    ready: bool,
}

impl Drop for PendingStream<'_> {
    fn drop(&mut self) {
        if !self.ready {
            self.playback.stop(self.id);
        }
    }
}

pub enum LiveError {
    Busy,
    NoSignal,
}

struct Activity {
    profile: i64,
    item: i64,
    touched: tokio::time::Instant,
    since: i64,
    last: i64,
    title: String,
}

#[derive(Default)]
struct ActivityLedger {
    active: HashMap<Option<i64>, Activity>,
    stopped: Vec<Activity>,
}

impl ActivityLedger {
    fn reap(&mut self) {
        self.active.retain(|_, entry| {
            if entry.touched.elapsed() <= TTL {
                return true;
            }
            self.stopped.push(Activity {
                title: std::mem::take(&mut entry.title),
                ..*entry
            });
            false
        });
    }
}

impl Playback {
    pub fn ffmpeg(&self) -> Command {
        command(&self.ffmpeg)
    }
    pub fn new(ffmpeg: OsString, ffprobe: OsString, dir: PathBuf) -> std::io::Result<Self> {
        let dir = dir.join("hmp-hls");
        std::fs::create_dir_all(&dir)?;
        Ok(Self {
            sessions: Mutex::default(),
            activity: Mutex::default(),
            ffmpeg,
            ffprobe,
            dir,
            recording_tuners: Arc::default(),
            encoder: Encoder::Software,
            vaapi_device: std::env::var("VAAPI_DEVICE")
                .unwrap_or_else(|_| "/dev/dri/renderD128".into()),
        })
    }

    pub async fn detect_encoder(&mut self, selection: &str) {
        let mut available = vec![Encoder::Nvenc, Encoder::Qsv];
        if cfg!(target_os = "linux") {
            available.push(Encoder::Vaapi);
        }
        available.push(Encoder::Amf);
        for encoder in available
            .into_iter()
            .filter(|encoder| selection == "auto" || selection == encoder.name())
        {
            let mut test = command(&self.ffmpeg);
            test.args(["-hide_banner", "-loglevel", "error"]);
            encoder.init(&mut test, &self.vaapi_device);
            test.args(["-f", "lavfi", "-i", "color=c=black:s=256x144:d=0.1"]);
            if encoder == Encoder::Vaapi {
                test.args(["-vf", VAAPI_UPLOAD]);
            }
            test.args(["-frames:v", "1", "-c:v", encoder.name(), "-f", "null", "-"]);
            if timeout(Duration::from_secs(10), test.status())
                .await
                .is_ok_and(|status| status.is_ok_and(|status| status.success()))
            {
                self.encoder = encoder;
                return;
            }
        }
    }

    pub fn encoder_name(&self) -> &'static str {
        self.encoder.name()
    }

    fn session(&self, id: &str, refresh: bool) -> Option<Arc<Session>> {
        let session = self.sessions.lock().unwrap().get(id)?.clone();
        if refresh {
            *session.touched.lock().unwrap() = Instant::now();
        }
        Some(session)
    }

    pub fn sweep(&self) {
        self.sessions.lock().unwrap().retain(|_, session| {
            let active = session.touched.lock().unwrap().elapsed() <= TTL;
            if !active {
                session.cancel();
            }
            active
        });
    }

    pub async fn thumbnail(&self, path: &Path) -> Option<Vec<u8>> {
        cover_image(&self.ffmpeg, path, false, 480, 5).await
    }

    pub fn stop_all(&self) {
        for (_, session) in self.sessions.lock().unwrap().drain() {
            session.cancel();
        }
    }

    pub fn stop(&self, id: &str) {
        let session = self.sessions.lock().unwrap().remove(id);
        if let Some(session) = session {
            session.cancel();
        }
    }

    fn start(
        &self,
        path: &Path,
        plan: &Plan,
        start: f64,
        candidate: Encoder,
    ) -> std::io::Result<String> {
        let dir = tempfile::Builder::new()
            .prefix("session-")
            .tempdir_in(&self.dir)?;
        let mut command = command(&self.ffmpeg);
        command.args(["-hide_banner", "-loglevel", "error", "-nostdin"]);
        let encoder = if plan.video == "h264" {
            candidate
        } else {
            Encoder::Software
        };
        encoder.init(&mut command, &self.vaapi_device);
        if encoder != Encoder::Software && plan.heavy {
            // Frames come back to memory, so every filter below still works.
            // FFmpeg decodes in software when the card cannot.
            command.args(["-hwaccel", "auto"]);
        }
        if start > 0.0 {
            command.args(["-ss", &start.to_string()]);
        }
        input(&mut command, path);
        // A picture cue can start before the seek point. Read only its stream from
        // the beginning while still seeking audio and video on input 0.
        let subtitle_input = if let Some(index) = plan
            .burn_sub
            .filter(|_| start > 0.0 && plan.video != "none")
        {
            command.args(["-discard", "all", &format!("-discard:{index}"), "none"]);
            input(&mut command, path);
            1
        } else {
            0
        };
        let audio = plan
            .audio_index
            .map_or_else(|| "0:a:0?".into(), |index| format!("0:{index}"));
        let mut filters = Vec::new();
        if let Some(height) = plan.height {
            let flags = if plan.tonemap {
                ":flags=fast_bilinear"
            } else {
                ""
            };
            filters.push(format!("scale=-2:{height}{flags}"));
        }
        if plan.tonemap {
            filters.push(TONEMAP.to_owned());
        }
        if encoder == Encoder::Vaapi {
            filters.push(VAAPI_UPLOAD.into());
        }
        match (plan.video, plan.burn_sub) {
            ("none", _) => {
                command.arg("-vn");
            }
            (_, Some(sub)) => {
                let tone = if plan.tonemap { TONEMAP } else { "null" };
                let scale = plan
                    .height
                    .map_or_else(String::new, |height| format!(",scale=-2:{height}"));
                let upload = if encoder == Encoder::Vaapi {
                    format!(",{VAAPI_UPLOAD}")
                } else {
                    String::new()
                };
                command.args([
                    "-filter_complex",
                    &format!(
                        "[0:v:0]{tone}[b];[b][{subtitle_input}:{sub}]overlay{scale}{upload}[v]"
                    ),
                    "-map",
                    "[v]",
                ]);
            }
            _ => {
                command.args(["-map", "0:v:0"]);
            }
        }
        command.args(["-map", &audio, "-sn", "-dn"]);
        if plan.video == "copy" {
            command.args(["-c:v", "copy"]);
        } else if plan.video == "h264" {
            let bitrate = plan.bitrate;
            let maxrate = (f64::from(bitrate) * 1.2).round() as u32;
            command.args(["-c:v", encoder.name()]).args(encoder.args());
            if encoder != Encoder::Vaapi {
                command.args([
                    "-b:v",
                    &format!("{bitrate}k"),
                    "-maxrate",
                    &format!("{maxrate}k"),
                    "-bufsize",
                    &format!("{}k", bitrate * 2),
                ]);
            }
            command.args(["-g", "48", "-keyint_min", "48", "-sc_threshold", "0"]);
            if !filters.is_empty() && plan.burn_sub.is_none() {
                command.args(["-vf", &filters.join(",")]);
            }
        }
        if plan.audio == "copy" && start == 0.0 {
            command.args(["-c:a", "copy"]);
        } else {
            command.args(["-c:a", "aac", "-b:a", "192k", "-ac", "2"]);
        }
        command
            .args([
                "-copyts",
                "-muxdelay",
                "0",
                "-muxpreload",
                "0",
                "-f",
                "hls",
                "-hls_time",
                "2",
                "-hls_list_size",
                "0",
                "-hls_playlist_type",
                "event",
                "-hls_flags",
                "independent_segments+temp_file",
                "-hls_segment_filename",
            ])
            .arg(dir.path().join("seg%05d.ts"))
            .arg(dir.path().join("index.m3u8"));
        let mut sessions = self.sessions.lock().unwrap();
        if sessions.len() >= 3 {
            let lru = sessions
                .iter()
                .min_by_key(|(_, session)| *session.touched.lock().unwrap())
                .map(|(id, _)| id.clone());
            if let Some(session) = lru.and_then(|id| sessions.remove(&id)) {
                session.cancel();
            }
        }
        let id = hex::encode(rand::random::<[u8; 16]>());
        sessions.insert(
            id.clone(),
            Arc::new(Session {
                child: Mutex::new(command.spawn()?),
                cancelled: AtomicBool::default(),
                dir,
                touched: Mutex::new(Instant::now()),
                source: None,
                live: None,
                _relay: None,
                web_profile: None,
                device: OnceLock::new(),
                viewer: OnceLock::new(),
            }),
        );
        Ok(id)
    }

    async fn start_file(
        &self,
        path: &Path,
        plan: &Plan,
        start: f64,
    ) -> std::io::Result<(String, Encoder)> {
        if plan.video != "h264" || self.encoder == Encoder::Software {
            return self
                .start(path, plan, start, Encoder::Software)
                .map(|id| (id, Encoder::Software));
        }
        if let Ok(id) = self.start(path, plan, start, self.encoder) {
            // A missing or rejected hardware context tends to fail at startup.
            // Keep normal HLS startup asynchronous once the child accepts it.
            sleep(Duration::from_millis(400)).await;
            if let Some(session) = self.session(&id, false) {
                let rejected = session
                    .child
                    .lock()
                    .unwrap()
                    .try_wait()
                    .is_ok_and(|status| status.is_some_and(|exit| !exit.success()));
                if !rejected {
                    return Ok((id, self.encoder));
                }
            }
            self.stop(&id);
        }
        self.start(path, plan, start, Encoder::Software)
            .map(|id| (id, Encoder::Software))
    }

    pub async fn live(
        &self,
        relay: crate::relay::Relay,
        opts: LiveOptions,
    ) -> Result<Value, LiveError> {
        self.start_stream(relay, opts, None).await
    }

    /// Remembers which device a conversion was started for.
    fn assign(&self, id: &str, viewer: Principal, video: bool) {
        if let Some(session) = self.session(id, false) {
            let _ = session.viewer.set((viewer.profile, video));
            if let Some(device) = viewer.id {
                let _ = session.device.set(device);
            }
        }
    }

    /// Profiles with an open conversion, and whether one of theirs is live TV or web video.
    fn watching(&self) -> HashMap<i64, bool> {
        let mut found = HashMap::new();
        for session in self.sessions.lock().unwrap().values() {
            if let Some((profile, video)) = session.viewer.get()
                && session.touched.lock().unwrap().elapsed() < Duration::from_secs(20)
            {
                *found.entry(*profile).or_default() |= *video && session.source.is_some();
            }
        }
        found
    }

    fn stop_profile(&self, profile: i64, audio: bool) {
        self.sessions.lock().unwrap().retain(|_, session| {
            let theirs = session
                .viewer
                .get()
                .is_some_and(|(id, video)| *id == profile && (audio || *video));
            if theirs {
                session.cancel();
            }
            !theirs
        });
    }

    pub(crate) fn stop_devices(&self, devices: &[i64]) {
        self.sessions.lock().unwrap().retain(|_, session| {
            let revoked = session
                .device
                .get()
                .is_some_and(|device| devices.contains(device));
            if revoked {
                session.cancel();
            }
            !revoked
        });
    }

    pub(crate) fn stop_user(&self, id: &str, profile: i64) {
        if self
            .session(id, false)
            .and_then(|session| session.web_profile)
            .is_none_or(|owner| owner == profile)
        {
            self.stop(id);
        }
    }

    pub(crate) fn stop_web(&self, id: &str, profile: i64) {
        if self
            .session(id, false)
            .is_some_and(|s| s.web_profile == Some(profile))
        {
            self.stop(id);
        }
    }

    pub(crate) async fn web(
        &self,
        relay: crate::relay::Relay,
        source: i64,
        profile: i64,
        start: f64,
        audio: Option<i64>,
        copy: bool,
    ) -> Result<Value, LiveError> {
        let opts = LiveOptions {
            source: -source,
            maximum: 2,
            audio,
            subtitle: None,
        };
        self.start_stream(
            relay,
            opts,
            Some(WebOptions {
                profile,
                start,
                copy,
            }),
        )
        .await
    }

    async fn start_stream(
        &self,
        relay: crate::relay::Relay,
        opts: LiveOptions,
        web: Option<WebOptions>,
    ) -> Result<Value, LiveError> {
        let (sid, session) = self.start_live(relay, &opts, web)?;
        let mut pending = PendingStream {
            playback: self,
            id: &sid,
            ready: false,
        };
        let deadline = Instant::now() + Duration::from_secs(20);
        let playlist = session.dir.path().join("index.m3u8");
        let info = session
            .live
            .as_ref()
            .expect("live sessions carry track information");
        while !session.is_cancelled() && Instant::now() < deadline {
            if tokio::fs::read_to_string(&playlist)
                .await
                .is_ok_and(|text| text.contains("#EXTINF"))
            {
                let info = info.lock().unwrap();
                let audio = opts.audio.or_else(|| {
                    info.tracks
                        .first()
                        .and_then(|track| track["index"].as_i64())
                });
                let tracks = if web.is_some() {
                    let chosen = nerdflix_library_core::media_decisions::audio_renditions(
                        info.tracks
                            .iter()
                            .filter_map(|t| Some((t["index"].as_i64()?, t["lang"].as_str()))),
                        audio,
                    );
                    info.tracks
                        .iter()
                        .filter(|t| t["index"].as_i64().is_some_and(|i| chosen.contains(&i)))
                        .cloned()
                        .collect()
                } else {
                    info.tracks.clone()
                };
                pending.ready = true;
                let mut answer = json!({
                    "mode":"hls","live":web.is_none(),"url":format!("/api/hls/{sid}/index.m3u8"),"sid":sid,
                    "start":web.map_or(0.0, |video| video.start),"audioTracks":tracks,
                    "subTracks":info.subtitles,"audioSel":audio,"subSel":opts.subtitle
                });
                // The playlist of a film only grows, so the player cannot tell how long it is.
                if web.is_some() {
                    answer["duration"] = json!(info.duration);
                }
                return Ok(answer);
            }
            if session
                .child
                .lock()
                .unwrap()
                .try_wait()
                .ok()
                .flatten()
                .is_some()
            {
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
        Err(if web.is_none() && info.lock().unwrap().busy {
            LiveError::Busy
        } else {
            LiveError::NoSignal
        })
    }

    fn start_live(
        &self,
        relay: crate::relay::Relay,
        opts: &LiveOptions,
        web: Option<WebOptions>,
    ) -> Result<(String, Arc<Session>), LiveError> {
        let mut sessions = self.sessions.lock().unwrap();
        let active = viewers(&sessions, opts.source)
            + self
                .recording_tuners
                .lock()
                .unwrap()
                .get(&opts.source)
                .copied()
                .unwrap_or(0);
        if active >= opts.maximum {
            return Err(LiveError::Busy);
        }
        if sessions.len() >= 3 {
            let lru = sessions
                .iter()
                .min_by_key(|(_, session)| *session.touched.lock().unwrap())
                .map(|(key, _)| key.clone());
            if let Some(session) = lru.and_then(|id| sessions.remove(&id)) {
                session.cancel();
            }
        }
        let dir = tempfile::Builder::new()
            .prefix("session-")
            .tempdir_in(&self.dir)
            .map_err(|_| LiveError::NoSignal)?;
        let mut cmd = command(&self.ffmpeg);
        for name in ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY"] {
            cmd.env_remove(name);
        }
        cmd.args(["-hide_banner", "-loglevel", "info", "-nostats", "-nostdin"]);
        let copy = web.is_some_and(|video| video.copy);
        if !copy {
            self.encoder.init(&mut cmd, &self.vaapi_device);
        }
        if let Some(start) = web.map(|video| video.start).filter(|start| *start > 0.0) {
            cmd.args(["-ss", &start.to_string()]);
        }
        cmd.args([
            "-fflags",
            "+genpts+discardcorrupt",
            "-protocol_whitelist",
            "http,tcp,crypto",
            "-rw_timeout",
            "15000000",
            "-i",
            &relay.url,
        ]);
        let upload = if self.encoder == Encoder::Vaapi {
            format!(",{VAAPI_UPLOAD}")
        } else {
            String::new()
        };
        if copy {
            cmd.args(["-map", "0:v:0?"]);
        } else if let Some(index) = opts.subtitle {
            cmd.args([
                "-filter_complex",
                &format!("[0:v:0][0:{index}]overlay,scale=-2:720{upload}[v]"),
                "-map",
                "[v]",
            ]);
        } else {
            cmd.args(["-map", "0:v:0?", "-vf", &format!("scale=-2:720{upload}")]);
        }
        let audio = opts
            .audio
            .map_or_else(|| "0:a:0?".into(), |index| format!("0:{index}"));
        cmd.args(["-map", &audio, "-sn", "-dn"]);
        if copy {
            cmd.args(["-c", "copy"]);
        } else {
            cmd.args(["-c:v", self.encoder.name()])
                .args(self.encoder.args());
            if self.encoder != Encoder::Vaapi {
                cmd.args(["-b:v", "4000k", "-maxrate", "4800k", "-bufsize", "8000k"]);
            }
            cmd.args([
                "-g",
                "48",
                "-keyint_min",
                "48",
                "-sc_threshold",
                "0",
                "-c:a",
                "aac",
                "-b:a",
                "160k",
                "-ac",
                "2",
            ]);
        }
        cmd.args([
            "-f",
            "hls",
            "-hls_time",
            "2",
            "-hls_list_size",
            if web.is_some() { "0" } else { "16" },
            "-hls_flags",
            if web.is_some() {
                "independent_segments+temp_file"
            } else {
                "delete_segments+independent_segments+omit_endlist+temp_file"
            },
            "-hls_segment_filename",
        ])
        .arg(dir.path().join("seg%05d.ts"))
        .arg(dir.path().join("index.m3u8"))
        .stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|_| LiveError::NoSignal)?;
        let live = Arc::new(Mutex::new(LiveInfo::default()));
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(track_log(stderr, live.clone()));
        }
        let sid = hex::encode(rand::random::<[u8; 16]>());
        let session = Arc::new(Session {
            child: Mutex::new(child),
            cancelled: AtomicBool::default(),
            dir,
            touched: Mutex::new(Instant::now()),
            source: Some(opts.source),
            live: Some(live),
            _relay: Some(relay),
            web_profile: web.map(|video| video.profile),
            device: OnceLock::new(),
            viewer: OnceLock::new(),
        });
        sessions.insert(sid.clone(), session.clone());
        Ok((sid, session))
    }

    pub fn beat(&self, principal: Principal, item: i64) {
        let key = (principal.role == Role::Device)
            .then_some(principal.id)
            .flatten();
        if let Some(entry) = self
            .activity
            .lock()
            .unwrap()
            .active
            .get_mut(&key)
            .filter(|entry| entry.item == item)
        {
            entry.touched = tokio::time::Instant::now();
            entry.last = now_ms();
        }
    }

    pub fn activity(&self) -> Vec<(Option<i64>, i64, i64, i64)> {
        let mut activity = self.activity.lock().unwrap();
        activity.reap();
        activity
            .active
            .iter()
            .map(|(&device, live)| (device, live.profile, live.item, live.since))
            .collect()
    }

    pub fn take_stopped(&self) -> Vec<(i64, i64, String, i64)> {
        let mut activity = self.activity.lock().unwrap();
        activity.reap();
        activity
            .stopped
            .drain(..)
            .map(|entry| {
                (
                    entry.item,
                    entry.profile,
                    entry.title,
                    (entry.last.saturating_sub(entry.since) + 500) / 1000,
                )
            })
            .collect()
    }

    pub fn reserve_tuner(&self, source: i64, maximum: usize) -> Option<TunerLease> {
        let sessions = self.sessions.lock().unwrap();
        let mut counts = self.recording_tuners.lock().unwrap();
        let used = counts.entry(source).or_default();
        if viewers(&sessions, source) + *used >= maximum {
            return None;
        }
        *used += 1;
        Some(TunerLease {
            source,
            counts: self.recording_tuners.clone(),
        })
    }

    pub fn record(
        &self,
        relay: &crate::relay::Relay,
        seconds: i64,
        path: &Path,
    ) -> std::io::Result<Child> {
        let mut cmd = command(&self.ffmpeg);
        for name in ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY"] {
            cmd.env_remove(name);
        }
        cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-protocol_whitelist",
            "http,tcp,crypto",
            "-rw_timeout",
            "15000000",
            "-i",
            &relay.url,
            "-map",
            "0:v:0?",
            "-map",
            "0:a?",
            "-sn",
            "-dn",
            "-c",
            "copy",
            "-t",
            &seconds.to_string(),
            "-f",
            "matroska",
        ])
        .arg(path)
        .stdin(Stdio::piped())
        .spawn()
    }

    fn play(
        &self,
        principal: Principal,
        item: i64,
        title: &str,
        max: Option<i64>,
    ) -> ApiResult<bool> {
        let key = (principal.role == Role::Device)
            .then_some(principal.id)
            .flatten();
        let mut entries = self.activity.lock().unwrap();
        entries.reap();
        let others = entries
            .active
            .iter()
            .filter(|(k, entry)| **k != key && entry.profile == principal.profile)
            .count();
        if let Some(max) = max.filter(|max| others as i64 >= *max) {
            let devices = if max == 1 { "device" } else { "devices" };
            return Err(ApiError::rate(format!(
                "this profile can play on {max} {devices} at once"
            )));
        }
        let now = now_ms();
        let previous = entries.active.remove(&key);
        let starting = previous.as_ref().is_none_or(|entry| entry.item != item);
        let since = match previous {
            Some(entry) if entry.item == item => entry.since,
            Some(entry) => {
                entries.stopped.push(entry);
                now
            }
            None => now,
        };
        entries.active.insert(
            key,
            Activity {
                profile: principal.profile,
                item,
                touched: tokio::time::Instant::now(),
                since,
                last: now,
                title: title.to_owned(),
            },
        );
        Ok(starting)
    }
}

fn viewers(sessions: &HashMap<String, Arc<Session>>, source: i64) -> usize {
    sessions
        .values()
        .filter(|session| {
            session.source == Some(source)
                && session
                    .child
                    .lock()
                    .unwrap()
                    .try_wait()
                    .ok()
                    .flatten()
                    .is_none()
        })
        .count()
}

/// The first "Duration: 01:31:44.57" that ffmpeg prints. Endless streams say N/A.
fn input_length(log: &str) -> Option<f64> {
    let text = log.split("Duration: ").nth(1)?.split(',').next()?;
    let seconds = text.split(':').try_fold(0.0, |total, part| {
        Some(total * 60.0 + part.trim().parse::<f64>().ok()?)
    })?;
    (seconds > 0.0).then_some(seconds)
}

#[test]
fn reads_the_length_of_an_input() {
    let log = |text| format!("Input #0\n  Duration: {text}, start: 0.0, bitrate: 1 kb/s");
    assert_eq!(input_length(&log("01:31:44.50")), Some(5504.5));
    assert_eq!(input_length(&log("N/A")), None);
    assert_eq!(input_length("nothing"), None);
}

async fn track_log(mut pipe: tokio::process::ChildStderr, info: Arc<Mutex<LiveInfo>>) {
    use regex::Regex;
    use std::sync::LazyLock;
    static TRACK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"Stream #0:([0-9]+)(?:\[[^\]]*\])?(?:\(([a-zA-Z0-9_-]+)\))?[^:\n]*: (Audio|Subtitle): ([a-zA-Z0-9_]+)").unwrap()
    });
    let mut chunk = [0; 4096];
    let mut head = Vec::new();
    let mut scanned = false;
    while let Ok(n) = pipe.read(&mut chunk).await {
        if n == 0 {
            break;
        }
        if chunk[..n].windows(3).any(|window| window == b"503") {
            info.lock().unwrap().busy = true;
        }
        if !scanned {
            head.extend_from_slice(&chunk[..n]);
            let text = String::from_utf8_lossy(&head);
            if text.contains("Output #0") || head.len() > 64_000 {
                let mut info = info.lock().unwrap();
                info.duration = input_length(&text);
                for track in TRACK.captures_iter(text.split("Output #0").next().unwrap_or("")) {
                    let index = track[1].parse::<i64>().unwrap_or(0);
                    let language = track
                        .get(2)
                        .map(|lang| lang.as_str())
                        .filter(|lang| *lang != "und");
                    let value = json!({"index":index,"lang":language,"codec":&track[4]});
                    if &track[3] == "Audio" {
                        info.tracks.push(value);
                    } else if matches!(
                        &track[4],
                        "dvb_subtitle" | "dvd_subtitle" | "dvdsub" | "hdmv_pgs_subtitle" | "xsub"
                    ) {
                        info.subtitles.push(value);
                    }
                }
                scanned = true;
            }
        }
    }
}

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile, Public};
    api.route("/media/{id}/playback", Method::POST, Profile, post(play));
    api.route("/stream/{id}", Method::GET, Public, get(stream));
    api.route(
        "/stream/{id}/mp4/{ticket}",
        Method::GET,
        Public,
        get(stream_mp4),
    );
    api.route("/hls/{sid}/{name}", Method::GET, Public, get(hls_file));
    api.route("/hls/{sid}", Method::DELETE, Profile, delete(stop_hls));
    api.route("/subtitles/{id}/{file}", Method::GET, Public, get(subtitle));
    api.route("/art/{id}", Method::GET, Public, get(art));
    api.route("/media/{id}/chapters", Method::GET, Profile, get(chapters));
    api.route("/media/{id}/lyrics", Method::GET, Profile, get(lyrics));
    api.route("/settings", Method::GET, Profile, get(get_prefs));
    api.route("/settings", Method::PUT, Adults, put(update_prefs));
}

fn command(program: &OsStr) -> Command {
    let mut command = Command::new(program);
    command
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    command
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(OsStr::to_str)
        .unwrap_or("")
        .to_ascii_lowercase()
}

pub fn input(command: &mut Command, path: &Path) {
    if matches!(extension(path).as_str(), "ts" | "mts" | "m2ts") {
        command.args(["-f", "mpegts"]);
    }
    command.arg("-i").arg(path);
}

#[derive(Default, Deserialize)]
struct Signature {
    exp: Option<i64>,
    sig: Option<String>,
}

pub fn signed_url(auth: &Auth, p: Principal, name: &str, id: i64, ttl: i64) -> String {
    let exp = now_ms() / 1000 + ttl;
    format!("{name}?exp={exp}&sig={}", auth.sign_stream(p, id, exp))
}

pub fn playback_row(db: &Connection, id: i64, profile: i64) -> ApiResult<Value> {
    let visible = visible_content(db, profile)?;
    rows(
        db,
        &format!("SELECT m.* FROM media m WHERE m.id = ? AND m.missing = 0 AND {visible}"),
        [id],
    )?
    .pop()
    .ok_or_else(ApiError::missing)
}

async fn signed_row(
    state: Shared,
    id: i64,
    query: Signature,
    headers: &HeaderMap,
) -> ApiResult<(Value, Option<u64>)> {
    let token = bearer(headers).to_owned();
    with_db(state, move |db, state| {
        if let (Some(exp), Some(sig)) = (query.exp, query.sig)
            && state.auth.verify_stream(db, id, exp, &sig)?
        {
            let row = rows(db, "SELECT * FROM media WHERE id = ? AND missing = 0", [id])?
                .pop()
                .ok_or_else(ApiError::missing)?;
            let link = crate::auth::link_of(&sig);
            // A signed address outlives the check that playback started with.
            if let Some(link) = link
                && let Some(profile) = crate::auth::link_profile(db, link)?
            {
                crate::screen_time::check(db, profile, row["kind"] != "audio")?;
            }
            return Ok((row, link));
        }
        let p = state
            .auth
            .authenticate(db, &token)?
            .ok_or_else(ApiError::unauthorized)?;
        Ok((playback_row(db, id, p.profile)?, p.link))
    })
    .await
}

/// Counts live and web video, and ends the conversions of profiles whose time is up.
/// A film from the library counts through the progress that its player saves.
pub async fn watch_limits(state: &Shared) {
    let watching = state.playback.watching();
    if watching.is_empty() {
        return;
    }
    let _ = with_db(state.clone(), move |db, state| {
        for (profile, live) in watching {
            if live {
                crate::screen_time::note(db, state, profile)?;
            }
            if crate::screen_time::blocked(db, profile, false)?.is_some() {
                state.playback.stop_profile(profile, true);
            } else if crate::screen_time::blocked(db, profile, true)?.is_some() {
                state.playback.stop_profile(profile, false);
            }
        }
        Ok(())
    })
    .await;
}

#[derive(Clone, Copy, PartialEq)]
pub enum Watching {
    /// It has no time limit.
    Download,
    /// Music and radio have allowed hours only.
    Audio,
    Film,
    Live,
}

/// Whether this device may keep receiving: it is still paired and its profile has time left.
fn may_continue(
    db: &Connection,
    state: &crate::http::AppState,
    link: u64,
    kind: Watching,
) -> ApiResult<bool> {
    let Some(profile) = crate::auth::link_profile(db, link)? else {
        return Ok(false);
    };
    if kind == Watching::Live {
        crate::screen_time::note(db, state, profile)?;
    }
    let video = kind != Watching::Audio;
    Ok(kind == Watching::Download || crate::screen_time::blocked(db, profile, video)?.is_none())
}

/// Ends a long response soon after its device is revoked or its time is up. One open request can carry a whole film.
pub fn while_paired(
    state: Shared,
    device: Option<u64>,
    kind: Watching,
    response: Response,
) -> Response {
    let Some(link) = device else {
        return response;
    };
    let (parts, mut body) = response.into_parts();
    let watched = async_stream::stream! {
        let mut checked = Instant::now();
        while let Some(frame) = std::future::poll_fn(|cx| axum::body::HttpBody::poll_frame(std::pin::Pin::new(&mut body), cx)).await {
            if checked.elapsed() >= Duration::from_secs(5) {
                let paired = with_db(state.clone(), move |db, state| may_continue(db, state, link, kind));
                if !matches!(paired.await, Ok(true)) {
                    yield Err(axum::Error::new(std::io::Error::other("this device can no longer play this")));
                    break;
                }
                checked = Instant::now();
            }
            match frame {
                Ok(frame) => if let Ok(bytes) = frame.into_data() { yield Ok(bytes); },
                Err(error) => { yield Err(error); break; }
            }
        }
    };
    Response::from_parts(parts, Body::from_stream(watched))
}

async fn stream(
    State(state): State<Shared>,
    RoutePath(id): RoutePath<i64>,
    Query(query): Query<Signature>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let (row, device) = signed_row(state.clone(), id, query, &headers).await?;
    let watch = state.clone();
    let watching = if row["kind"] == "audio" {
        Watching::Audio
    } else {
        Watching::Film
    };
    let path = PathBuf::from(row["path"].as_str().ok_or_else(ApiError::missing)?);
    let kind = match extension(&path).as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "ts" | "mts" | "m2ts" => "video/mp2t",
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "m4a" => "audio/mp4",
        "ogg" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "aac" => "audio/aac",
        _ => "application/octet-stream",
    };
    if let Some((source, key)) = crate::storage::webdav_media(&state, &path).await? {
        let size = row["size"].as_u64().ok_or_else(ApiError::missing)?;
        let Some((start, end, partial)) =
            range_bounds(size, headers.get("range").and_then(|r| r.to_str().ok()))
        else {
            return Ok(range_unsatisfied(size));
        };
        let mut upstream = source
            .read(&key, start, end, size)
            .await
            .map_err(|_| ApiError::upstream("WebDAV file unavailable"))?;
        let body = Body::from_stream(async_stream::stream! {
            let mut remaining = end - start + 1;
            while remaining > 0 {
                match upstream.chunk().await {
                    Ok(Some(chunk)) if (chunk.len() as u64) <= remaining => {
                        remaining -= chunk.len() as u64;
                        yield Ok(chunk);
                    }
                    _ => { yield Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof)); break; }
                }
            }
        });
        return ranged_body(kind, start, end, size, partial, body)
            .map(|response| while_paired(watch, device, watching, response));
    }
    let opened = timeout(
        Duration::from_secs(5),
        crate::storage::open_media(state, &path),
    )
    .await
    .map_err(|_| ApiError::missing())??;
    region_response(
        opened,
        kind,
        headers.get("range").and_then(|r| r.to_str().ok()),
    )
    .await
    .map(|response| while_paired(watch, device, watching, response))
}

async fn stream_mp4(
    State(state): State<Shared>,
    RoutePath((id, ticket)): RoutePath<(i64, String)>,
    Query(query): Query<Signature>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let (row, device) = signed_row(state.clone(), id, query, &headers).await?;
    let watch = state.clone();
    let watching = if row["kind"] == "audio" {
        Watching::Audio
    } else {
        Watching::Film
    };
    let path = PathBuf::from(row["path"].as_str().ok_or_else(ApiError::missing)?);
    let opened = timeout(
        Duration::from_secs(5),
        crate::storage::open_playback_mp4(state, &path, ticket),
    )
    .await
    .map_err(|_| ApiError::missing())??;
    region_response(
        opened,
        "video/mp4",
        headers.get("range").and_then(|value| value.to_str().ok()),
    )
    .await
    .map(|response| while_paired(watch, device, watching, response))
}

pub async fn file_response(path: &Path, kind: &str, range: Option<&str>) -> ApiResult<Response> {
    let opened = timeout(Duration::from_secs(5), crate::storage::open_file(path))
        .await
        .map_err(|_| ApiError::missing())?
        .map_err(|_| ApiError::missing())?;
    region_response(opened, kind, range).await
}

async fn region_response(
    (mut file, offset, size): (File, u64, u64),
    kind: &str,
    range: Option<&str>,
) -> ApiResult<Response> {
    let Some((start, end, partial)) = range_bounds(size, range) else {
        return Ok(range_unsatisfied(size));
    };
    if start > 0 || offset > 0 {
        file.seek(std::io::SeekFrom::Start(
            offset.checked_add(start).ok_or_else(ApiError::missing)?,
        ))
        .await
        .map_err(ApiError::internal)?;
    }
    let count = end - start + 1;
    ranged_body(
        kind,
        start,
        end,
        size,
        partial,
        Body::from_stream(file_stream(file.take(count))),
    )
}

fn range_bounds(size: u64, range: Option<&str>) -> Option<(u64, u64, bool)> {
    let range = range.and_then(|range| {
        let (start, end) = range.strip_prefix("bytes=")?.split_once('-')?;
        (!start.is_empty() || !end.is_empty())
            .then_some((start, end))
            .filter(|_| {
                [start, end]
                    .iter()
                    .all(|s| s.bytes().all(|c| c.is_ascii_digit()))
            })
    });
    let last = size.saturating_sub(1);
    let parse = |digits: &str| digits.parse::<u64>().unwrap_or(u64::MAX);
    let (start, end) = match range {
        Some(("", suffix)) => (size.saturating_sub(parse(suffix)), last),
        Some((start, "")) => (parse(start), last),
        Some((start, end)) => (parse(start), parse(end).min(last)),
        None => (0, last),
    };
    (size != 0 && start <= end && start < size).then_some((start, end, range.is_some()))
}

fn range_unsatisfied(size: u64) -> Response {
    (
        StatusCode::RANGE_NOT_SATISFIABLE,
        [("content-range", format!("bytes */{size}"))],
    )
        .into_response()
}

fn ranged_body(
    kind: &str,
    start: u64,
    end: u64,
    size: u64,
    partial: bool,
    body: Body,
) -> ApiResult<Response> {
    let mut response = Response::builder()
        .header("content-type", kind)
        .header("content-length", end - start + 1)
        .header("accept-ranges", "bytes")
        .header("access-control-allow-origin", "*");
    if partial {
        response = response
            .status(StatusCode::PARTIAL_CONTENT)
            .header("content-range", format!("bytes {start}-{end}/{size}"));
    }
    response.body(body).map_err(ApiError::internal)
}

/// Ties a new conversion to its device. The device may have been revoked while the
/// conversion was starting, so look again after `stop_devices` can already see it.
pub(crate) async fn claim(
    state: &Shared,
    sid: &str,
    viewer: Principal,
    video: bool,
) -> ApiResult<()> {
    state.playback.assign(sid, viewer, video);
    let Some(link) = viewer.link else {
        return Ok(());
    };
    let paired = with_db(state.clone(), move |db, _| {
        Ok(crate::auth::link_active(db, link)?)
    })
    .await;
    if !matches!(paired, Ok(true)) {
        state.playback.stop(sid);
        return Err(ApiError::unauthorized());
    }
    Ok(())
}

fn session_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
}

async fn stop_hls(
    State(state): State<Shared>,
    Extension(principal): Extension<Principal>,
    RoutePath(id): RoutePath<String>,
) -> ApiResult<Response> {
    if !session_id(&id) {
        return Ok(StatusCode::BAD_REQUEST.into_response());
    }
    if state
        .playback
        .session(&id, false)
        .and_then(|session| session.web_profile)
        .is_some_and(|profile| profile != principal.profile)
    {
        return Err(ApiError::missing());
    }
    state.playback.stop(&id);
    Ok(([("access-control-allow-origin", "*")], ok()).into_response())
}

async fn hls_file(
    State(state): State<Shared>,
    RoutePath((id, name)): RoutePath<(String, String)>,
    method: Method,
) -> ApiResult<Response> {
    let playlist = name == "index.m3u8";
    let segment = name
        .strip_prefix("seg")
        .and_then(|name| name.strip_suffix(".ts"))
        .is_some_and(|number| number.len() == 5 && number.bytes().all(|ch| ch.is_ascii_digit()));
    if !session_id(&id) || !(playlist || segment) {
        return Ok(StatusCode::BAD_REQUEST.into_response());
    }
    let head = method == Method::HEAD;
    let missing = || {
        if head {
            Ok(StatusCode::NOT_FOUND.into_response())
        } else {
            Err(ApiError::missing())
        }
    };
    let Some(session) = state.playback.session(&id, !head) else {
        return missing();
    };
    let path = session.dir.path().join(name);
    let deadline = Instant::now() + Duration::from_secs(20);
    while !session.is_cancelled() && Instant::now() < deadline {
        if playlist {
            if let Ok(file) = tokio::fs::read_to_string(&path).await
                && file.contains("#EXTINF")
            {
                return Ok((
                    [
                        ("content-type", "application/vnd.apple.mpegurl"),
                        ("cache-control", "no-store"),
                        ("access-control-allow-origin", "*"),
                    ],
                    file,
                )
                    .into_response());
            }
        } else if let Ok(response) = file_response(&path, "video/mp2t", None).await {
            return Ok(response);
        }
        if let Some(status) = session
            .child
            .lock()
            .unwrap()
            .try_wait()
            .map_err(ApiError::internal)?
        {
            if session.is_cancelled() {
                break;
            }
            if !status.success() {
                return Ok((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": format!("ffmpeg exited with {status}") })),
                )
                    .into_response());
            }
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }
    if playlist
        && session.source.is_none()
        && !session.is_cancelled()
        && session
            .child
            .lock()
            .unwrap()
            .try_wait()
            .map_err(ApiError::internal)?
            .is_none()
    {
        return Ok((
            StatusCode::SERVICE_UNAVAILABLE,
            [
                ("retry-after", "1"),
                ("cache-control", "no-store"),
                ("access-control-allow-origin", "*"),
            ],
        )
            .into_response());
    }
    missing()
}

pub async fn run_output(mut command: Command, seconds: u64, limit: u64) -> Option<Vec<u8>> {
    let child = command.stdout(Stdio::piped()).spawn().ok()?;
    read_output(child, seconds, limit).await
}

async fn read_output(mut child: Child, seconds: u64, limit: u64) -> Option<Vec<u8>> {
    let stdout = child.stdout.take()?;
    timeout(Duration::from_secs(seconds), async move {
        let mut bytes = Vec::new();
        stdout.take(limit + 1).read_to_end(&mut bytes).await.ok()?;
        if bytes.len() as u64 > limit || !child.wait().await.ok()?.success() {
            return None;
        }
        Some(bytes)
    })
    .await
    .ok()
    .flatten()
}

fn chapter_rows(input: &Value) -> Vec<(String, f64, f64)> {
    input["chapters"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|chapter| {
            let title = chapter["tags"]["title"].as_str().unwrap_or("").to_owned();
            let time = |field| {
                chapter[field]
                    .as_str()?
                    .parse::<f64>()
                    .ok()
                    .filter(|time| time.is_finite())
            };
            Some((title, time("start_time")?, time("end_time")?))
        })
        .collect()
}

async fn chapters(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult {
    let row = with_db(state.clone(), move |db, _| playback_row(db, id, p.profile)).await?;
    let path = Path::new(row["path"].as_str().ok_or_else(ApiError::missing)?);
    let mut command = command(&state.playback.ffprobe);
    command.args(["-v", "quiet", "-print_format", "json", "-show_chapters"]);
    input(&mut command, path);
    let result = run_output(command, 15, 4 << 20)
        .await
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .unwrap_or(Value::Null);
    let chapters: Vec<_> = chapter_rows(&result)
        .into_iter()
        .map(|(title, start, end)| json!({ "title": title, "start": start, "end": end }))
        .collect();
    Ok(Json(json!(chapters)))
}

fn lrc(source: &str) -> Value {
    use regex::Regex;
    use std::sync::LazyLock;
    static OFFSET: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^\[offset:\s*(-?[0-9]+)\s*\]").unwrap());
    static TAG: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^\[[a-z]{2,}:[^\]]*\]\s*$").unwrap());
    static STAMP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\[([0-9]{1,3}):([0-9]{2})(?:[.:]([0-9]{1,3}))?\]").unwrap());
    let mut offset = 0.0;
    let mut plain = Vec::new();
    let mut timed = Vec::new();
    let source = source.replace('\r', "");
    for line in source.lines() {
        if let Some(value) = OFFSET.captures(line) {
            offset = value[1].parse::<f64>().unwrap_or(0.0) / 1000.0;
            continue;
        }
        if TAG.is_match(line) {
            continue;
        }
        let text = STAMP.replace_all(line, "");
        let mut found = false;
        for stamp in STAMP.captures_iter(line) {
            let fraction = stamp.get(3).map_or(0.0, |v| {
                v.as_str().parse::<f64>().unwrap_or(0.0) / 10_f64.powi(v.len() as i32)
            });
            let time = stamp[1].parse::<f64>().unwrap_or(0.0) * 60.0
                + stamp[2].parse::<f64>().unwrap_or(0.0)
                + fraction;
            timed.push(((time + offset).max(0.0), text.trim().to_owned()));
            found = true;
        }
        if !found && !text.trim().is_empty() {
            plain.push(json!({"t": 0, "text": text.trim()}));
        }
    }
    if timed.is_empty() {
        plain.truncate(2000);
        return json!({ "synced": false, "lines": plain });
    }
    timed.sort_by(|a, b| a.0.total_cmp(&b.0));
    let lines: Vec<_> = timed
        .into_iter()
        .take(2000)
        .map(|(time, text)| json!({"t": time, "text": text}))
        .collect();
    json!({ "synced": true, "lines": lines })
}

async fn lyrics(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult {
    let row = with_db(state.clone(), move |db, _| playback_row(db, id, p.profile)).await?;
    let path = Path::new(row["path"].as_str().ok_or_else(ApiError::missing)?);
    for ext in ["lrc", "LRC", "txt"] {
        let side = path.with_extension(ext);
        let content = timeout(Duration::from_secs(5), async {
            let file = File::open(side).await.ok()?;
            let mut buf = Vec::new();
            file.take(1 << 20).read_to_end(&mut buf).await.ok()?;
            (buf.len() < 1 << 20).then_some(buf)
        })
        .await
        .ok()
        .flatten();
        if let Some(content) = content {
            return Ok(Json(lrc(&String::from_utf8_lossy(&content))));
        }
    }
    let mut command = command(&state.playback.ffprobe);
    command.args([
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_entries",
        "format_tags",
    ]);
    input(&mut command, path);
    let result = run_output(command, 15, 4 << 20)
        .await
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .unwrap_or(Value::Null);
    let embedded = result["format"]["tags"]
        .as_object()
        .into_iter()
        .flat_map(|tags| tags.iter())
        .find_map(|(key, value)| {
            let key = key.to_ascii_lowercase();
            let key = key.strip_prefix("unsynced").unwrap_or(&key);
            (key == "lyrics" || key.starts_with("lyrics-"))
                .then(|| value.as_str())
                .flatten()
        })
        .unwrap_or("");
    Ok(Json(lrc(embedded)))
}

async fn subtitle(
    State(state): State<Shared>,
    RoutePath((id, file)): RoutePath<(i64, String)>,
    Query(query): Query<Signature>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let index = file
        .strip_suffix(".vtt")
        .filter(|s| (1..=12).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit()))
        .and_then(|i| i.parse::<i64>().ok());
    let Some(index) = index else {
        return Ok(StatusCode::BAD_REQUEST.into_response());
    };
    let (row, _) = signed_row(state.clone(), id, query, &headers).await?;
    let vtt = [
        ("content-type", "text/vtt; charset=utf-8"),
        ("access-control-allow-origin", "*"),
    ];
    if index >= crate::captions::FIRST {
        let text = with_db(state, move |db, _| {
            Ok(crate::captions::text(db, id, index)?)
        });
        return Ok((vtt, text.await?.ok_or_else(ApiError::missing)?).into_response());
    }
    if !tracks(&row, "subs")
        .iter()
        .any(|track| track["text"] == true && track["index"] == index)
    {
        return Err(ApiError::missing());
    }
    let path = row["path"].as_str().ok_or_else(ApiError::missing)?;
    let cache = state
        .data_dir
        .join("subs")
        .join(format!("{id}-{index}.cache"));
    let Some(output) = subtitle_bytes(&state.playback.ffmpeg, path, index, cache).await else {
        return Ok((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "subtitle extraction failed" })),
        )
            .into_response());
    };
    Ok((vtt, output).into_response())
}

// Both servers use this stamp so a rollback can reuse the same cached WebVTT.
async fn subtitle_stamp(path: &str) -> Option<String> {
    let source = tokio::fs::metadata(path).await.ok()?;
    if !source.is_file() {
        return None;
    }
    let nanos = match source.modified().ok()?.duration_since(UNIX_EPOCH) {
        Ok(since) => since.as_nanos() as i128,
        Err(before) => -(before.duration().as_nanos() as i128),
    };
    let stamp = format!("{path}\0{}\0{nanos}", source.len());
    Some(format!("{:x}\n", Sha256::digest(stamp)))
}

async fn subtitle_bytes(ffmpeg: &OsStr, path: &str, index: i64, cache: PathBuf) -> Option<Vec<u8>> {
    let revision = subtitle_stamp(path).await;
    if let Some(revision) = &revision
        && let Ok(mut saved) = tokio::fs::read(&cache).await
        && saved.starts_with(revision.as_bytes())
    {
        saved.drain(..revision.len());
        return Some(saved);
    }
    let mut command = command(ffmpeg);
    command.args(["-hide_banner", "-loglevel", "error"]);
    input(&mut command, Path::new(path));
    command.args(["-map", &format!("0:{index}"), "-f", "webvtt", "-"]);
    let output = run_output(command, 60, 32 << 20).await?;
    if let Some(revision) = revision
        && subtitle_stamp(path).await.as_ref() == Some(&revision)
    {
        return tokio::task::spawn_blocking(move || {
            let store = || -> std::io::Result<()> {
                let dir = cache.parent().expect("subtitle cache has a parent");
                std::fs::create_dir_all(dir)?;
                let mut file = tempfile::NamedTempFile::new_in(dir)?;
                file.write_all(revision.as_bytes())?;
                file.write_all(&output)?;
                file.persist(cache)?;
                Ok(())
            };
            let _ = store();
            output
        })
        .await
        .ok();
    }
    Some(output)
}

fn tracks(row: &Value, key: &str) -> Vec<Value> {
    row["streams"]
        .as_str()
        .and_then(|value| serde_json::from_str::<Value>(value).ok())
        .and_then(|mut streams| streams.get_mut(key)?.take().as_array().cloned())
        .unwrap_or_default()
}

async fn art(
    State(state): State<Shared>,
    RoutePath(id): RoutePath<i64>,
    Query(query): Query<Signature>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let (row, _) = signed_row(state.clone(), id, query, &headers).await?;
    if row["kind"] != "audio" {
        return Err(ApiError::missing());
    }
    let dir = state.data_dir.join("art");
    let cached = dir.join(format!("{id}.jpg"));
    let empty = dir.join(format!("{id}.none"));
    let path = PathBuf::from(row["path"].as_str().ok_or_else(ApiError::missing)?);
    let art_headers = [
        ("content-type", "image/jpeg"),
        ("cache-control", "private, max-age=86400"),
    ];
    if let Ok(file) = File::open(&cached).await
        && let Ok(metadata) = file.metadata().await
        && metadata.is_file()
    {
        return Ok((
            art_headers,
            [("content-length", metadata.len().to_string())],
            Body::from_stream(file_stream(file)),
        )
            .into_response());
    }
    if tokio::fs::try_exists(&empty).await.unwrap_or(false) {
        return Err(ApiError::missing());
    }
    let mut cover = cover_image(&state.playback.ffmpeg, &path, true, 500, 3).await;
    if cover.is_none()
        && let Some(parent) = path.parent()
        && let Ok(mut entries) = tokio::fs::read_dir(parent).await
    {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if name.split_once('.').is_some_and(|(stem, ext)| {
                matches!(stem, "cover" | "folder" | "front" | "albumart" | "album")
                    && matches!(ext, "jpg" | "jpeg" | "png" | "webp")
            }) {
                cover = cover_image(&state.playback.ffmpeg, &entry.path(), false, 500, 3).await;
                break;
            }
        }
    }
    let Some(cover) = cover else {
        if tokio::fs::create_dir_all(&dir).await.is_ok() {
            let _ = tokio::fs::write(empty, []).await;
        }
        return Err(ApiError::missing());
    };
    if tokio::fs::create_dir_all(&dir).await.is_ok() {
        let temp = dir.join(format!(
            "{id}-{}.tmp",
            hex::encode(rand::random::<[u8; 8]>())
        ));
        if tokio::fs::write(&temp, &cover).await.is_err()
            || tokio::fs::rename(&temp, &cached).await.is_err()
        {
            let _ = tokio::fs::remove_file(temp).await;
        }
    }
    Ok((art_headers, cover).into_response())
}

async fn cover_image(
    ffmpeg: &OsStr,
    path: &Path,
    embedded: bool,
    width: u32,
    quality: u32,
) -> Option<Vec<u8>> {
    let mut command = command(ffmpeg);
    command
        .args(["-hide_banner", "-loglevel", "error", "-i"])
        .arg(path);
    if embedded {
        command.args(["-map", "0:v:0", "-an"]);
    }
    command.args([
        "-vf",
        &format!("scale='min({width},iw)':-2"),
        "-frames:v",
        "1",
        "-q:v",
        &quality.to_string(),
        "-f",
        "image2pipe",
        "-c:v",
        "mjpeg",
        "-",
    ]);
    run_output(command, 30, 8 << 20)
        .await
        .filter(|bytes| !bytes.is_empty())
}

fn tag<'a>(tags: &'a Value, name: &str) -> Option<&'a str> {
    tags.as_object()?
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))?
        .1
        .as_str()
}

pub async fn is_partial(path: &Path) -> bool {
    if !matches!(
        path.extension()
            .and_then(OsStr::to_str)
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("mp4" | "mov" | "m4v" | "m4a")
    ) {
        return false;
    }
    let Ok(mut file) = File::open(path).await else {
        return false;
    };
    let Ok(metadata) = file.metadata().await else {
        return false;
    };
    let length = metadata.len();
    let mut offset = 0;
    let mut header = [0; 8];
    while length - offset >= 8 {
        if file.seek(std::io::SeekFrom::Start(offset)).await.is_err()
            || file.read_exact(&mut header).await.is_err()
        {
            return false;
        }
        let size = u32::from_be_bytes(header[..4].try_into().unwrap());
        let size = if size == 1 {
            if file.read_exact(&mut header).await.is_err() {
                return true;
            }
            u64::from_be_bytes(header)
        } else {
            u64::from(size)
        };
        if size < 8 {
            return false;
        }
        if size > length - offset {
            return true;
        }
        offset += size;
    }
    false
}

pub async fn probe(state: Shared, row: Value, path: &Path) -> ApiResult<Value> {
    let mut command = command(&state.playback.ffprobe);
    command.args([
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        "-show_chapters",
    ]);
    input(&mut command, path);
    let result = match command.stdout(Stdio::piped()).spawn() {
        Ok(child) => read_output(child, 30, 16 << 20).await,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(row),
        Err(_) => None,
    }
    .and_then(|output| serde_json::from_slice::<Value>(&output).ok());
    let Some(result) = result else {
        return with_db(state, move |db, _| {
            db.execute(
                "UPDATE media SET probed = 1 WHERE id = ? AND path = ? AND probed = 0",
                params![row["id"].as_i64(), row["path"].as_str()],
            )?;
            let mut row = row;
            row["probed"] = json!(1);
            Ok(row)
        })
        .await;
    };
    let chapters = chapter_rows(&result);
    let mut media = row;
    let partial = is_partial(path).await;
    let mut audio = Vec::new();
    let mut subs = Vec::new();
    let mut hdr = false;
    media["duration"] = json!(
        result["format"]["duration"]
            .as_str()
            .and_then(|dur| dur.parse::<f64>().ok())
            .filter(|dur| dur.is_finite() && *dur > 0.0)
    );
    media["container"] = json!(
        result["format"]["format_name"]
            .as_str()
            .and_then(|container| container.split(',').next())
    );
    for stream in result["streams"].as_array().into_iter().flatten() {
        let codec = stream["codec_name"].as_str().unwrap_or("unknown");
        let lang =
            tag(&stream["tags"], "language").filter(|lang| !lang.is_empty() && *lang != "und");
        let title = tag(&stream["tags"], "title").filter(|title| !title.is_empty());
        let mut track = json!({ "index": stream["index"], "codec": codec });
        if let Some(lang) = lang {
            track["lang"] = json!(lang);
        }
        if let Some(title) = title {
            track["title"] = json!(title);
        }
        match stream["codec_type"].as_str() {
            Some("video")
                if stream["disposition"]["attached_pic"] != 1 && media["vcodec"].is_null() =>
            {
                media["vcodec"] = json!(codec);
                media["width"] = stream["width"].clone();
                media["height"] = stream["height"].clone();
                hdr = matches!(
                    stream["color_transfer"].as_str(),
                    Some("smpte2084" | "arib-std-b67")
                );
            }
            Some("audio") => {
                if media["acodec"].is_null() {
                    media["acodec"] = json!(codec);
                }
                if !stream["channels"].is_null() {
                    track["channels"] = stream["channels"].clone();
                }
                track["default"] = json!(stream["disposition"]["default"] == 1);
                audio.push(track);
            }
            Some("subtitle") => {
                let title = title.unwrap_or("").to_ascii_lowercase();
                track["default"] = json!(stream["disposition"]["default"] == 1);
                track["forced"] = json!(stream["disposition"]["forced"] == 1);
                track["sdh"] = json!(
                    stream["disposition"]["hearing_impaired"] == 1
                        || title.contains("sdh")
                        || title.contains("hearing")
                        || title
                            .split(|ch: char| !ch.is_alphanumeric() && ch != '_')
                            .any(|word| word == "cc")
                );
                track["text"] = json!(matches!(
                    codec,
                    "subrip" | "srt" | "ass" | "ssa" | "webvtt" | "mov_text" | "text"
                ));
                subs.push(track);
            }
            _ => {}
        }
    }
    media["streams"] = json!(json!({ "audio": audio, "subs": subs, "hdr": hdr }).to_string());
    if media["kind"] == "audio" {
        let tags = &result["format"]["tags"];
        let year = tag(tags, "date")
            .or_else(|| tag(tags, "year"))
            .and_then(|value| value.get(..4)?.parse::<i64>().ok())
            .filter(|year| *year > 1800);
        let track = tag(tags, "track")
            .and_then(|value| value.split('/').next()?.trim().parse::<i64>().ok())
            .filter(|track| *track != 0);
        let gain = tag(tags, "replaygain_track_gain")
            .and_then(|value| value.split_whitespace().next()?.parse::<f64>().ok())
            .filter(|gain| gain.is_finite());
        if let Some(title) = tag(tags, "title").filter(|title| !title.is_empty()) {
            media["title"] = json!(title);
            media["show_key"] = json!(crate::scanner::normalize_title(title));
        }
        media["artist"] = json!(tag(tags, "artist").or_else(|| tag(tags, "album_artist")));
        media["album"] = json!(tag(tags, "album"));
        media["track"] = json!(track);
        if year.is_some() {
            media["year"] = json!(year);
        }
        if gain.is_some() {
            media["gain"] = json!(gain);
            media["gain_src"] = json!("tag");
        }
    }
    with_db(state, move |db, _| {
        let tx = db.transaction()?;
        let updated = tx.execute("UPDATE media SET probed=1, partial=?, duration=?, container=?, width=?, height=?, vcodec=?, acodec=?, streams=?,
            title=?, show_key=?, artist=?, album=?, track=?, year=?, gain=?, gain_src=?
            WHERE id=? AND path=? AND probed=0",
            params![partial, media["duration"].as_f64(), media["container"].as_str(), media["width"].as_i64(), media["height"].as_i64(),
                media["vcodec"].as_str(), media["acodec"].as_str(), media["streams"].as_str(), media["title"].as_str(),
                media["show_key"].as_str(), media["artist"].as_str(), media["album"].as_str(), media["track"].as_i64(),
                media["year"].as_i64(), media["gain"].as_f64(), media["gain_src"].as_str(), media["id"].as_i64(), media["path"].as_str()])?;
        if updated != 0 {
            crate::scanner::index_media(&tx, media["id"].as_i64().unwrap_or(0), media["show_key"].as_str().unwrap_or(""))?;
            crate::scanner::apply_edits(&tx)?;
            for (kind, names) in [("intro", ["intro", "introduction", "opening", "op", ""]), ("credits", ["end credits", "credits", "ending", "outro", "ed"])] {
                if let Some((_, start, end)) = chapters.iter().find(|(title, start, end)| {
                    let title = title.trim().to_ascii_lowercase();
                    end > start && names.iter().filter(|name| !name.is_empty()).any(|name| title.strip_prefix(name).is_some_and(|rest| {
                        rest.chars().next().is_none_or(|ch| !ch.is_ascii_alphanumeric() && ch != '_')
                    }))
                }) {
                    tx.execute("INSERT OR IGNORE INTO markers (media_id, kind, start, end) VALUES (?, ?, ?, ?)",
                        params![media["id"].as_i64(), kind, start, end])?;
                }
            }
        }
        tx.commit()?;
        media["probed"] = json!(1);
        media["partial"] = json!(i32::from(partial));
        Ok(media)
    }).await
}

const PREFS: &[(&str, &str)] = &[
    ("audioMode", "default"),
    ("audioLang", "en"),
    ("subMode", "learn"),
    ("subLang", "en"),
    ("subLearned", ""),
];

fn valid_pref(key: &str, value: &str) -> bool {
    match key {
        "audioMode" => matches!(value, "default" | "language" | "original"),
        "subMode" => matches!(value, "off" | "foreign" | "always" | "learn"),
        "subLearned" if value == "off" => true,
        _ => (2..=3).contains(&value.len()) && value.bytes().all(|ch| ch.is_ascii_lowercase()),
    }
}

fn prefs(db: &Connection, pid: i64) -> rusqlite::Result<Value> {
    let mut defaults = json!({});
    let mut stored = json!({});
    let mut valid = true;
    for (key, default) in PREFS {
        if !default.is_empty() {
            defaults[*key] = json!(default);
        }
        let value =
            setting(db, &format!("pref_{pid}_{key}"))?.or(setting(db, &format!("pref_{key}"))?);
        if let Some(value) = value {
            valid &= valid_pref(key, &value);
            stored[*key] = json!(value);
        } else if !default.is_empty() {
            stored[*key] = json!(default);
        }
    }
    Ok(if valid { stored } else { defaults })
}

async fn get_prefs(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    with_db(state, move |db, _| Ok(Json(prefs(db, p.profile)?))).await
}

async fn update_prefs(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let body = body.map_or(Value::Null, |Json(body)| body);
    if !body.is_object() && !body.is_array() {
        return Err(ApiError::bad("body must be an object"));
    }
    let mut updates = Vec::new();
    for (key, _) in PREFS {
        if let Some(value) = body.get(*key) {
            let value = value
                .as_str()
                .filter(|value| valid_pref(key, value))
                .ok_or_else(|| ApiError::bad(format!("bad {key}")))?;
            updates.push((*key, value.to_owned()));
        }
    }
    with_db(state, move |db, _| {
        let tx = db.transaction()?;
        for (key, value) in updates {
            set_setting(&tx, &format!("pref_{}_{key}", p.profile), &value)?;
        }
        tx.commit()?;
        Ok(Json(prefs(db, p.profile)?))
    })
    .await
}

fn normalize_lang(value: &Value) -> Option<String> {
    let code = value
        .as_str()?
        .split(['-', '_'])
        .next()?
        .to_ascii_lowercase();
    let normalized = match code.as_str() {
        "" | "und" | "mis" | "mul" | "zxx" => return None,
        "eng" => "en",
        "fre" | "fra" => "fr",
        "spa" => "es",
        "ger" | "deu" => "de",
        "ita" => "it",
        "por" => "pt",
        "rus" => "ru",
        "jpn" => "ja",
        "kor" => "ko",
        "chi" | "zho" => "zh",
        "ara" => "ar",
        "hin" => "hi",
        "dut" | "nld" => "nl",
        "swe" => "sv",
        "nor" => "no",
        "dan" => "da",
        "fin" => "fi",
        "pol" => "pl",
        "tur" => "tr",
        "heb" => "he",
        "gre" | "ell" => "el",
        "cze" | "ces" => "cs",
        "hun" => "hu",
        "tha" => "th",
        "vie" => "vi",
        "ukr" => "uk",
        "rum" | "ron" => "ro",
        _ => &code,
    };
    Some(normalized.into())
}

fn label(track: &Value) -> String {
    let lang = normalize_lang(&track["lang"]);
    let mut text = match lang.as_deref() {
        Some("en") => "English",
        Some("fr") => "French",
        Some("es") => "Spanish",
        Some("de") => "German",
        Some("it") => "Italian",
        Some("pt") => "Portuguese",
        Some("ru") => "Russian",
        Some("ja") => "Japanese",
        Some("ko") => "Korean",
        Some("zh") => "Chinese",
        Some("ar") => "Arabic",
        Some("hi") => "Hindi",
        _ => track["lang"].as_str().unwrap_or("Unknown"),
    }
    .to_owned();
    let title = track["title"].as_str().unwrap_or("");
    if !title.is_empty()
        && !matches!(
            title.to_lowercase().as_str(),
            "english" | "français" | "francais" | "spanish"
        )
    {
        text.push_str(" · ");
        text.push_str(title);
    }
    if track["sdh"] == true && !title.to_ascii_lowercase().contains("sdh") {
        text.push_str(" (SDH)");
    }
    if track["forced"] == true {
        text.push_str(" (forced)");
    }
    text
}

struct Plan {
    video: &'static str,
    audio: &'static str,
    audio_index: Option<i64>,
    height: Option<i64>,
    bitrate: u32,
    tonemap: bool,
    burn_sub: Option<i64>,
    /// The source is heavy enough to decode on the graphics card.
    heavy: bool,
    reasons: Vec<String>,
}

fn allows(request: &Value, key: &str, codec: &str, cast: bool) -> bool {
    let (known, defaults, cast_caps): (&[&str], &[&str], &[&str]) = match key {
        "containers" => (
            &["mp4", "webm", "mkv", "mp3", "flac", "ogg", "aac", "wav"],
            &["mp4", "webm"],
            &[],
        ),
        "video" => (&["h264", "hevc", "vp8", "vp9", "av1"], &["h264"], &["h264"]),
        _ => (
            &[
                "aac",
                "mp3",
                "opus",
                "flac",
                "vorbis",
                "ac3",
                "eac3",
                "pcm_s16le",
            ],
            &["aac", "mp3", "opus"],
            &["aac", "mp3"],
        ),
    };
    if cast {
        return cast_caps.contains(&codec);
    }
    if request["caps"].is_null() || request["caps"] == false {
        return defaults.contains(&codec);
    }
    known.contains(&codec)
        && request["caps"][key]
            .as_array()
            .is_some_and(|values| values.iter().any(|v| v == codec))
}

fn playback_height_limit(opts: &Value, limit: Option<i64>) -> Option<i64> {
    let requested = opts["maxHeight"]
        .as_i64()
        .filter(|h| *h > 0)
        .map(|h| h.clamp(2, 16384) / 2 * 2);
    let max = if opts["cast"] == true {
        Some(requested.unwrap_or(1080).min(1080))
    } else {
        requested
    };
    limit
        .map(|limit| max.unwrap_or(limit).min(limit) / 2 * 2)
        .or(max)
}

fn plan_playback(
    row: &Value,
    path: &Path,
    opts: &Value,
    pref: &Value,
    limit: Option<i64>,
) -> (Plan, Option<i64>) {
    let cast = opts["cast"] == true;
    let audio_only = row["kind"] == "audio";
    let ext = extension(path);
    let container = match ext.as_str() {
        "m4v" | "m4a" | "mov" => "mp4",
        "m2ts" | "mts" => "ts",
        "opus" => "ogg",
        _ => &ext,
    };
    let audio = tracks(row, "audio");
    let subs = tracks(row, "subs");
    let default = audio
        .iter()
        .find(|track| track["default"] == true)
        .or(audio.first());
    let target = match pref["audioMode"].as_str() {
        Some("language") => normalize_lang(&pref["audioLang"]),
        Some("original") => normalize_lang(&row["language"]),
        _ => None,
    };
    let chosen = if let Some(index) = opts["audioIndex"].as_i64() {
        audio.iter().find(|track| track["index"] == index)
    } else if let Some(target) = target {
        let candidates: Vec<_> = audio
            .iter()
            .filter(|track| {
                let title = track["title"].as_str().unwrap_or("").to_ascii_lowercase();
                ![
                    "commentary",
                    "description",
                    "descriptive",
                    "audio desc",
                    "narrat",
                ]
                .iter()
                .any(|text| title.contains(text))
                    && normalize_lang(&track["lang"]).as_ref() == Some(&target)
            })
            .collect();
        candidates
            .iter()
            .find(|track| track["default"] == true)
            .copied()
            .or(candidates.first().copied())
            .or(default)
    } else {
        default
    };
    let chosen_index = chosen.and_then(|track| track["index"].as_i64());
    let nondefault = chosen.is_some()
        && default.is_some()
        && chosen_index != default.and_then(|track| track["index"].as_i64());
    let video_codec = row["vcodec"].as_str();
    let audio_codec = chosen
        .and_then(|track| track["codec"].as_str())
        .or(row["acodec"].as_str());
    let video_ok = audio_only || video_codec.is_none_or(|codec| allows(opts, "video", codec, cast));
    let audio_ok = audio_codec.is_none_or(|codec| allows(opts, "audio", codec, cast));
    let height = row["height"].as_i64();
    let max = playback_height_limit(opts, limit);
    let resize = max.filter(|max| !audio_only && height.is_some_and(|h| h > *max));
    let force = opts["forceTranscode"] == true;
    let burn_sub = opts["burnSub"].as_i64().filter(|index| {
        !audio_only
            && subs
                .iter()
                .any(|s| s["index"] == *index && s["text"] != true)
    });
    let mut reasons = Vec::new();
    if !allows(opts, "containers", container, cast) {
        reasons.push(format!("container {container} not supported"));
    }
    if !video_ok {
        reasons.push(format!("video {} not supported", video_codec.unwrap_or("")));
    }
    if !audio_ok {
        reasons.push(format!("audio {} not supported", audio_codec.unwrap_or("")));
    }
    if nondefault {
        reasons.push("non-default audio track".into());
    }
    if let Some(max) = resize {
        reasons.push(format!("taller than {max}p"));
    }
    if force {
        reasons.push("forced".into());
    }
    if burn_sub.is_some() {
        reasons.push("burn-in subtitles".into());
    }
    let direct_audio = chosen_index.or_else(|| default.and_then(|track| track["index"].as_i64()));
    let reencode = !video_ok
        || resize.is_some()
        || !matches!(video_codec, Some("h264" | "hevc"))
        || force
        || burn_sub.is_some();
    let video = if audio_only {
        "none"
    } else if reencode {
        "h264"
    } else {
        "copy"
    };
    let audio = if audio_ok && matches!(audio_codec, Some("aac" | "mp3")) {
        "copy"
    } else {
        "aac"
    };
    let bitrate = match resize.or(height).unwrap_or(1080) {
        1501.. => 20000,
        901.. => 8000,
        651.. => 4000,
        401.. => 1800,
        _ => 900,
    };
    let tonemap = !audio_only
        && reencode
        && row["streams"]
            .as_str()
            .and_then(|value| serde_json::from_str::<Value>(value).ok())
            .is_some_and(|streams| streams["hdr"] == true);
    (
        Plan {
            video,
            audio,
            audio_index: chosen_index,
            height: resize,
            bitrate,
            tonemap,
            burn_sub,
            heavy: matches!(row["vcodec"].as_str(), Some("hevc" | "av1" | "vp9"))
                || row["height"].as_i64().is_some_and(|height| height > 1200),
            reasons,
        },
        direct_audio,
    )
}

fn preferred_subtitle(subs: &[Value], heard: Option<&Value>, prefs: &Value) -> Option<i64> {
    let target = match prefs["subMode"].as_str()? {
        "off" => return None,
        "learn" if prefs["subLearned"] == "off" => return None,
        "learn" => normalize_lang(&prefs["subLearned"])?,
        _ => normalize_lang(&prefs["subLang"])?,
    };
    if prefs["subMode"] == "foreign" {
        let heard = normalize_lang(&heard?["lang"])?;
        if heard == target {
            return None;
        }
    }
    subs.iter()
        .filter(|s| s["text"] == true && normalize_lang(&s["lang"]).as_ref() == Some(&target))
        .min_by_key(|s| match (s["forced"] == true, s["sdh"] == true) {
            (true, _) => 2,
            (false, true) => 1,
            (false, false) => 0,
        })
        .and_then(|s| s["index"].as_i64())
}

async fn play(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Extension(peer): Extension<std::net::IpAddr>,
    RoutePath(id): RoutePath<i64>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> ApiResult<Response> {
    let opts = body.map_or_else(|| json!({}), |Json(value)| value);
    Ok(Json(offer(state, p, peer, id, headers, opts).await?).into_response())
}

pub(crate) async fn offer(
    state: Shared,
    p: Principal,
    peer: std::net::IpAddr,
    id: i64,
    headers: HeaderMap,
    mut opts: Value,
) -> ApiResult<Value> {
    let (row, prefs, limits, pangolin, captions) = with_db(state.clone(), move |db, _| {
        let limits = db
            .query_row(
                "SELECT max_streams, max_height FROM profiles WHERE id = ?",
                [p.profile],
                |row| Ok((row.get::<_, Option<i64>>(0)?, row.get::<_, Option<i64>>(1)?)),
            )
            .optional()?
            .unwrap_or_default();
        let row = playback_row(db, id, p.profile)?;
        crate::screen_time::check(db, p.profile, row["kind"] != "audio")?;
        Ok((
            row,
            prefs(db, p.profile)?,
            limits,
            crate::db::setting(db, "pangolin_url")?,
            crate::captions::tracks(db, id)?,
        ))
    })
    .await?;
    let path = PathBuf::from(row["path"].as_str().ok_or_else(ApiError::missing)?);
    if crate::storage::webdav_media(&state, &path).await?.is_none()
        && !timeout(
            Duration::from_secs(5),
            crate::storage::open_media(state.clone(), &path),
        )
        .await
        .is_ok_and(|outcome| outcome.is_ok())
    {
        return Err(ApiError::gone("file is not available (library offline?)"));
    }
    // Network documents and recordings on a desktop host have their own conversion below.
    let transcode = state.capabilities.transcode
        && !(state.capabilities.embedded()
            && (crate::storage::is_document(&path)
                || state
                    .recording_dir
                    .as_deref()
                    .is_some_and(|folder| path.parent() == Some(folder))));
    let mut row = if row["probed"] == 0 && transcode {
        probe(state.clone(), row, &path).await?
    } else {
        row
    };
    let document = if !transcode && row["kind"] != "audio" {
        crate::storage::inspect_playback_video(state.clone(), &path).await
    } else {
        None
    };
    if let Some(format) = &document {
        row["vcodec"] = json!(format.video);
        row["acodec"] = json!(format.audio);
        row["height"] = json!(format.height);
    }
    let peer = match peer {
        std::net::IpAddr::V6(address) => {
            address.to_ipv4_mapped().map_or(peer, std::net::IpAddr::V4)
        }
        _ => peer,
    };
    let incoming = (if state.trust_proxy {
        headers.get("x-forwarded-host")
    } else {
        None
    })
    .or_else(|| headers.get("host"))
    .and_then(|value| value.to_str().ok())
    .and_then(|value| axum::http::uri::Authority::try_from(value).ok());
    let connector = pangolin
        .as_deref()
        .and_then(|url| url::Url::parse(url).ok());
    let connected = incoming
        .as_ref()
        .zip(connector.as_ref())
        .is_some_and(|(incoming, base)| {
            base.host_str()
                .is_some_and(|host| host.eq_ignore_ascii_case(incoming.host()))
        });
    let remote_default = transcode && !state.capabilities.embedded() && opts["cast"] != true && row["kind"] != "audio"
        && opts["maxHeight"].as_i64().is_none_or(|height| height <= 0)
        // 100.64/10 is carrier NAT and Tailscale: not the home network, so cap it like any remote viewer
        && (connected || crate::network::public_ip(peer)
            || matches!(peer, std::net::IpAddr::V4(a) if a.octets()[0] == 100 && (64..128).contains(&a.octets()[1])));
    if remote_default && let Some(options) = opts.as_object_mut() {
        options.insert("maxHeight".into(), json!(720));
        let seconds = row["duration"].as_f64().unwrap_or(0.0);
        let bytes = row["size"].as_f64().unwrap_or(0.0);
        if seconds > 0.0 && bytes * 8.0 / seconds > 6_000_000.0 {
            options.insert("forceTranscode".into(), json!(true));
        }
    }
    let (plan, direct_audio) = plan_playback(&row, &path, &opts, &prefs, limits.1);
    let mut converted = None;
    let mut encoded = false;
    if !transcode && !plan.reasons.is_empty() {
        let cast = opts["cast"] == true;
        if opts["audioIndex"].is_null()
            && opts["burnSub"].is_null()
            && opts["forceTranscode"] != true
            && allows(&opts, "containers", "mp4", cast)
            && allows(&opts, "video", "h264", cast)
            && allows(&opts, "audio", "aac", cast)
            && row["kind"] != "audio"
            && !cast
        {
            let height = playback_height_limit(&opts, limits.1);
            if plan.reasons.len() == 1 && plan.reasons[0].starts_with("container ") {
                converted =
                    crate::storage::prepare_playback_mp4(state.clone(), &path, height, false).await;
            }
            if converted.is_none()
                && document.is_some()
                && plan.reasons.iter().all(|reason| {
                    ["container ", "video ", "audio ", "taller than "]
                        .iter()
                        .any(|prefix| reason.starts_with(prefix))
                })
            {
                converted =
                    crate::storage::prepare_playback_mp4(state.clone(), &path, height, true).await;
                encoded = converted.is_some();
            }
        }
        if converted.is_none() {
            return Err(ApiError::forbidden(
                "this host cannot play this media with the requested settings",
            ));
        }
    }

    let direct = plan.reasons.is_empty() || converted.is_some();
    let audio_index = if direct {
        direct_audio
    } else {
        plan.audio_index
    };
    let duration = row["duration"].as_f64().unwrap_or(0.0);
    let start = opts["start"]
        .as_f64()
        .unwrap_or(0.0)
        .clamp(0.0, (duration - 5.0).max(0.0));
    let base = if opts["cast"] == true {
        let host = headers.get("host").and_then(|host| host.to_str().ok());
        let secure_base = host.map(|host| format!("https://{host}"));
        if opts["castBase"]
            .as_str()
            .is_some_and(|base| Some(base) == secure_base.as_deref())
        {
            secure_base.unwrap()
        } else {
            state.lan_url()
        }
    } else {
        String::new()
    };
    let audio = tracks(&row, "audio");
    let mut subs = tracks(&row, "subs");
    subs.extend(captions);
    let heard = audio
        .iter()
        .find(|track| track["index"].as_i64() == audio_index && audio_index.is_some());
    let exp = now_ms() / 1000 + 6 * 3600;
    let sig = state.auth.sign_stream(p, id, exp);
    let subtitles: Vec<_> = subs.iter().filter(|s| s["text"] == true).map(|s| {
        let index = s["index"].as_i64().unwrap_or(0);
        json!({ "index": index, "label": label(s), "lang": s["lang"], "sdh": s["sdh"] == true, "forced": s["forced"] == true,
            "default": s["default"] == true, "url": format!("{base}/api/subtitles/{id}/{index}.vtt?exp={exp}&sig={sig}") })
    }).collect();
    let bitmap: Vec<_> = subs
        .iter()
        .filter(|s| s["text"] != true)
        .map(|s| json!({ "index": s["index"], "label": label(s), "lang": s["lang"] }))
        .collect();
    let audio_menu: Vec<_> = audio.iter().map(|a| {
        let mut label = label(a);
        if let Some(channels) = a["channels"].as_i64().filter(|n| *n > 0) {
            label.push_str(" · ");
            label.push_str(&match channels { 2 => "stereo".into(), 6 => "5.1".into(), 8 => "7.1".into(), _ => format!("{channels}ch") });
        }
        json!({ "index": a["index"], "label": label, "lang": a["lang"], "default": a["default"] == true })
    }).collect();
    let title = row["title"].as_str().unwrap_or("");
    if state.playback.play(p, id, title, limits.0)? {
        crate::webhooks::emit(
            state.clone(),
            "playback.start",
            json!({"mediaId":id,"title":title,"profile":p.profile}),
        );
    }
    if let Some(replace) = opts["replace"].as_str() {
        state.playback.stop_user(replace, p.profile);
    }
    let mut response = json!({
        "gain": row["gain"], "duration": duration, "subtitles": subtitles, "bitmapSubtitles": bitmap,
        "audio": audio_menu, "audioIndex": audio_index, "subtitleIndex": preferred_subtitle(&subs, heard, &prefs),
    });
    if direct {
        response["mode"] = json!("direct");
        if converted.is_some() {
            response["conversion"] = json!(if encoded { "transcode" } else { "remux" });
        }
        let stream = converted.map_or_else(
            || format!("{base}/api/stream/{id}"),
            |ticket| format!("{base}/api/stream/{id}/mp4/{ticket}"),
        );
        response["url"] = json!(format!("{stream}?exp={exp}&sig={sig}"));
        response["start"] = json!(0);
    } else {
        let (sid, encoder) = state
            .playback
            .start_file(&path, &plan, start)
            .await
            .map_err(ApiError::internal)?;
        response["mode"] = json!("hls");
        claim(&state, &sid, p, row["kind"] != "audio").await?;
        response["url"] = json!(format!("{base}/api/hls/{sid}/index.m3u8"));
        response["sid"] = json!(sid);
        response["start"] = json!(start);
        response["encoder"] = json!((plan.video == "h264").then(|| encoder.name()));
        response["plan"] =
            json!({ "video": plan.video, "audio": plan.audio, "reasons": plan.reasons });
    }
    Ok(response)
}

#[cfg(test)]
mod revoke_tests {
    use super::*;

    #[tokio::test]
    async fn a_revoked_device_loses_its_open_file_response() {
        let work = tempfile::tempdir().unwrap();
        let state = crate::tests::app_state(&work);
        let watch = |token: &str| {
            let device = crate::tests::paired_device(&state, token);
            let chunks = async_stream::stream! {
                yield Ok::<_, std::io::Error>("first");
                tokio::time::sleep(Duration::from_millis(5100)).await;
                yield Ok("second");
            };
            let response = Response::new(Body::from_stream(chunks));
            (
                device,
                while_paired(state.clone(), device.link, Watching::Film, response),
            )
        };
        let read = |response: Response| axum::body::to_bytes(response.into_body(), 99);
        let (_, kept) = watch("kept");
        assert_eq!(read(kept).await.unwrap(), "firstsecond");
        let (gone, response) = watch("gone");
        let delete = "DELETE FROM devices WHERE id=?";
        let deleted = state.db.lock().unwrap().execute(delete, [gone.id]);
        assert_eq!(deleted.unwrap(), 1);
        assert!(read(response).await.is_err());
    }

    #[tokio::test]
    async fn a_device_revoked_while_a_conversion_starts_does_not_keep_it() {
        let work = tempfile::tempdir().unwrap();
        let state = crate::tests::app_state(&work);
        let start = |sid: &str| {
            let child = tokio::process::Command::new("ffmpeg")
                .arg("-version")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let session = Session {
                child: Mutex::new(child),
                cancelled: AtomicBool::default(),
                dir: tempfile::tempdir().unwrap(),
                touched: Mutex::new(Instant::now()),
                source: None,
                live: None,
                _relay: None,
                web_profile: None,
                device: OnceLock::new(),
                viewer: OnceLock::new(),
            };
            let mut sessions = state.playback.sessions.lock().unwrap();
            sessions.insert(sid.into(), Arc::new(session));
        };
        let old = crate::tests::paired_device(&state, "old");
        start("kept");
        assert!(claim(&state, "kept", old, true).await.is_ok());

        start("late");
        // Revoked before the conversion was tied to it, and its row number is already reused.
        state
            .db
            .lock()
            .unwrap()
            .execute("DELETE FROM devices", [])
            .unwrap();
        state.playback.stop_devices(&[old.id.unwrap()]);
        let new = crate::tests::paired_device(&state, "new");
        assert_eq!(new.id, old.id);
        assert!(claim(&state, "late", old, true).await.is_err());
        assert!(state.playback.sessions.lock().unwrap().is_empty());
    }
}

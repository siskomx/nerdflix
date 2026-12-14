use std::{
    env,
    io::Write,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use axum::{
    Extension, Json,
    extract::State,
    http::Method,
    routing::{delete, get, post, put},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use regex::Regex;
use serde_json::{Value, json};
use tokio::{
    io::AsyncReadExt,
    process::{Child, Command},
    task::JoinHandle,
    time::{sleep, timeout},
};

use crate::{
    account::admin_only,
    admin::CLIENT,
    auth::Principal,
    db::{set_setting, setting},
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
};

#[derive(Default)]
struct TunnelLog {
    url: String,
    connected: bool,
}

#[derive(Default)]
struct Tunnel {
    mode: String,
    child: Option<Child>,
    log: Arc<Mutex<TunnelLog>>,
    error: String,
}

#[derive(Default)]
struct Tail {
    daemon: Option<Child>,
    auth: Option<JoinHandle<()>>,
    error: String,
    scheme: &'static str,
}

#[derive(Default)]
pub struct Runtime {
    tunnel: Mutex<Tunnel>,
    tail: tokio::sync::Mutex<Tail>,
}

fn command(binary: &str) -> Command {
    let mut cmd = Command::new(binary);
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd
}

impl Tunnel {
    fn status(&mut self, has: bool) -> Value {
        if let Some(child) = self.child.as_mut()
            && let Ok(Some(status)) = child.try_wait()
        {
            self.child = None;
            if !status.success() {
                self.error = format!("cloudflared stopped (exit {})", status.code().unwrap_or(1));
            }
        }
        let log = self.log.lock().unwrap();
        json!({"available":true,"running":self.child.is_some(),"mode":self.mode,"url":log.url,"connected":self.child.is_some()&&log.connected,"error":self.error,"hasToken":has})
    }

    fn spawn(&mut self, mode: &str, port: u16, token: Option<&str>) {
        *self = Self::default();
        self.mode = mode.to_owned();
        let mut cmd = command(&env::var("CLOUDFLARED").unwrap_or_else(|_| "cloudflared".into()));
        cmd.args(["tunnel", "--no-autoupdate"])
            .stderr(Stdio::piped());
        if mode == "quick" {
            cmd.args(["--url", &format!("http://127.0.0.1:{port}")])
                .env_remove("TUNNEL_TOKEN");
        } else {
            cmd.arg("run").env("TUNNEL_TOKEN", token.unwrap_or(""));
        }
        match cmd.spawn() {
            Ok(mut child) => {
                if let Some(stderr) = child.stderr.take() {
                    tokio::spawn(tunnel_log(stderr, self.log.clone()));
                }
                self.child = Some(child);
            }
            Err(error) => {
                self.error = if error.kind() == std::io::ErrorKind::NotFound {
                    "cloudflared is not installed on this server"
                } else {
                    "could not start cloudflared"
                }
                .into();
            }
        }
    }
}

async fn tunnel_log(mut reader: tokio::process::ChildStderr, log: Arc<Mutex<TunnelLog>>) {
    static URL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"https://[a-z0-9-]+\.trycloudflare\.com").unwrap());
    let mut bytes = [0; 4096];
    let mut last = String::new();
    while let Ok(n) = reader.read(&mut bytes).await {
        if n == 0 {
            break;
        }
        last.push_str(&String::from_utf8_lossy(&bytes[..n]));
        {
            let mut log = log.lock().unwrap();
            if let Some(url) = URL.find(&last) {
                log.url = url.as_str().into();
            }
            if last.contains("Registered tunnel connection") {
                log.connected = true;
            }
        }
        if let Some(end) = last.rfind('\n') {
            last.drain(..=end);
        }
        if last.len() > 8192 {
            last.clear();
        }
    }
}

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile};
    api.route("/tunnel", Method::GET, Profile, get(tunnel_status));
    api.route("/tunnel", Method::POST, Adults, post(tunnel_start));
    api.route("/tunnel", Method::DELETE, Adults, delete(tunnel_stop));
    api.route(
        "/tunnel/token",
        Method::DELETE,
        Adults,
        delete(tunnel_clear),
    );
    api.route("/domain", Method::GET, Profile, get(domain_status));
    api.route("/domain", Method::POST, Adults, post(domain_setup));
    api.route("/domain", Method::DELETE, Adults, delete(domain_stop));
    api.route("/tailscale", Method::GET, Profile, get(tail_status));
    api.route("/tailscale", Method::POST, Adults, post(tail_start));
    api.route("/tailscale", Method::DELETE, Adults, delete(tail_stop));
    api.route("/pangolin", Method::GET, Profile, get(pangolin_status));
    api.route("/pangolin", Method::PUT, Adults, put(pangolin_set));
    api.route(
        "/pangolin/setup",
        Method::POST,
        Adults,
        post(pangolin_setup),
    );
}

pub fn start(state: &Shared) -> tokio::task::JoinHandle<()> {
    let state = state.clone();
    tokio::spawn(async move {
        let config = with_db(state.clone(), |db, _| {
            Ok((
                setting(db, "tunnel_mode")?,
                setting(db, "cf_token")?,
                setting(db, "tailscale_on")?,
            ))
        })
        .await;
        if let Ok((mode, token, tail)) = config {
            if let Some(mode) = mode
                .as_deref()
                .filter(|mode| matches!(*mode, "quick" | "token"))
                && (mode == "quick" || token.as_ref().is_some_and(|token| !token.is_empty()))
            {
                state
                    .remote
                    .tunnel
                    .lock()
                    .unwrap()
                    .spawn(mode, state.port, token.as_deref());
            }
            if tail.is_some_and(|value| !value.is_empty()) {
                connect_tail(&state, None).await;
            }
        }
    })
}

async fn tunnel_status(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
) -> ApiResult {
    admin_only(p)?;
    let has = with_db(state.clone(), |db, _| {
        Ok(setting(db, "cf_token")?.is_some_and(|token| !token.is_empty()))
    })
    .await?;
    Ok(Json(state.remote.tunnel.lock().unwrap().status(has)))
}

async fn tunnel_start(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    static TOKEN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_=.-]{20,}$").unwrap());
    admin_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let mode = body["mode"]
        .as_str()
        .filter(|mode| matches!(*mode, "quick" | "token"))
        .ok_or_else(|| ApiError::bad("mode must be quick or token"))?
        .to_owned();
    let token = body["token"]
        .as_str()
        .map(str::trim)
        .filter(|token| mode == "token" && !token.is_empty())
        .map(str::to_owned);
    if token.as_ref().is_some_and(|token| !TOKEN.is_match(token)) {
        return Err(ApiError::bad(
            "that does not look like a Cloudflare tunnel token",
        ));
    }
    with_db(state, move |db, state| {
        let tx = db.transaction()?;
        if let Some(token) = token {
            set_setting(&tx, "cf_token", &token)?;
        }
        let saved = setting(&tx, "cf_token")?.filter(|token| !token.is_empty());
        if mode == "token" && saved.is_none() {
            return Err(ApiError::bad(
                "Paste the tunnel token from the Cloudflare dashboard first.",
            ));
        }
        set_setting(&tx, "tunnel_mode", &mode)?;
        tx.commit()?;
        let mut tunnel = state.remote.tunnel.lock().unwrap();
        tunnel.spawn(&mode, state.port, saved.as_deref());
        Ok(Json(tunnel.status(saved.is_some())))
    })
    .await
}

async fn tunnel_stop(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    with_db(state, |db, state| {
        set_setting(db, "tunnel_mode", "")?;
        let has = setting(db, "cf_token")?.is_some_and(|token| !token.is_empty());
        let mut tunnel = state.remote.tunnel.lock().unwrap();
        *tunnel = Tunnel::default();
        Ok(Json(tunnel.status(has)))
    })
    .await
}

async fn tunnel_clear(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
) -> ApiResult {
    admin_only(p)?;
    with_db(state, |db, _| {
        set_setting(db, "cf_token", "")?;
        Ok(ok())
    })
    .await
}

pub fn valid_hostname(host: &str) -> bool {
    static HOST: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$").unwrap()
    });
    host.len() <= 253 && HOST.is_match(host)
}

pub async fn cf(
    token: &str,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let request = CLIENT
        .request(
            method,
            format!("https://api.cloudflare.com/client/v4{path}"),
        )
        .bearer_auth(token)
        .timeout(Duration::from_secs(20))
        .header("content-type", "application/json");
    let request = if let Some(body) = body {
        request.json(&body)
    } else {
        request
    };
    let response = request
        .send()
        .await
        .map_err(|_| "Cloudflare did not answer")?;
    let status = response.status();
    let bytes = crate::network::read(response, 4 << 20).await?;
    let mut result: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    if !status.is_success() || result["success"] != true {
        let message = result["errors"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|error| error["message"].as_str())
            .collect::<Vec<_>>()
            .join("; ");
        return Err(format!(
            "Cloudflare: {}",
            if message.is_empty() {
                format!("HTTP {}", status.as_u16())
            } else {
                message
            }
        ));
    }
    Ok(result["result"].take())
}

pub async fn zone(token: &str, hostname: &str) -> Result<Value, String> {
    let mut name = hostname;
    while name.contains('.') {
        let result = cf(
            token,
            reqwest::Method::GET,
            &format!("/zones?name={name}"),
            None,
        )
        .await?;
        if !result[0].is_null() {
            return Ok(result[0].clone());
        }
        name = name.split_once('.').map_or("", |(_, rest)| rest);
    }
    Err(format!(
        "Cloudflare: no zone for {hostname} in this account. Add the domain to Cloudflare first."
    ))
}

fn component(value: &Value) -> Result<&str, String> {
    value
        .as_str()
        .filter(|v| {
            !v.is_empty()
                && v.len() < 200
                && v.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
        .ok_or_else(|| "Cloudflare returned an invalid resource identifier".into())
}

async fn create_domain(host: &str, key: &str, port: u16) -> Result<String, String> {
    let zone = zone(key, host).await?;
    let acct = component(&zone["account"]["id"])?;
    let zone = component(&zone["id"])?;
    let path = format!("/accounts/{acct}/cfd_tunnel");
    let tunnel = cf(
        key,
        Method::POST,
        &path,
        Some(
            json!({"name":format!("nerdflix-{}",hex::encode(rand::random::<[u8;3]>())),
        "config_src":"cloudflare","tunnel_secret":STANDARD.encode(rand::random::<[u8;32]>())}),
        ),
    )
    .await?;
    let id = component(&tunnel["id"])?;
    let path = format!("{path}/{id}");
    cf(key,Method::PUT,&format!("{path}/configurations"),Some(json!({"config":{"ingress":[
        {"hostname":host,"service":format!("http://localhost:{port}")},{"service":"http_status:404"}]}}))).await?;
    let records = format!("/zones/{zone}/dns_records");
    let old = cf(key, Method::GET, &format!("{records}?name={host}"), None).await?;
    let record = json!({"type":"CNAME","name":host,"content":format!("{id}.cfargotunnel.com"),"proxied":true});
    if old[0].is_null() {
        cf(key, Method::POST, &records, Some(record)).await?;
    } else {
        cf(
            key,
            Method::PUT,
            &format!("{records}/{}", component(&old[0]["id"])?),
            Some(record),
        )
        .await?;
    }
    cf(key, Method::GET, &format!("{path}/token"), None)
        .await?
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "Cloudflare did not return a tunnel token".into())
}

async fn domain_status(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
) -> ApiResult {
    admin_only(p)?;
    with_db(state, |db, _| {
        Ok(Json(
            json!({"hostname":setting(db,"public_domain")?.unwrap_or_default()}),
        ))
    })
    .await
}

async fn domain_setup(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let host = body["hostname"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !valid_hostname(&host) {
        return Err(ApiError::bad("Enter a hostname like media.example.com"));
    }
    let key = body["apiToken"]
        .as_str()
        .map(str::trim)
        .filter(|key| {
            key.len() >= 20
                && key
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
        })
        .ok_or_else(|| {
            ApiError::bad(
                "Paste a Cloudflare API token (Account: Cloudflare Tunnel edit, Zone: DNS edit).",
            )
        })?;
    let token = create_domain(&host, key, state.port)
        .await
        .map_err(ApiError::upstream)?;
    with_db(state, move |db, state| {
        let tx = db.transaction()?;
        set_setting(&tx, "cf_token", &token)?;
        set_setting(&tx, "public_domain", &host)?;
        set_setting(&tx, "tunnel_mode", "token")?;
        tx.commit()?;
        state
            .remote
            .tunnel
            .lock()
            .unwrap()
            .spawn("token", state.port, Some(&token));
        Ok(Json(json!({"hostname":host})))
    })
    .await
}

async fn domain_stop(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    with_db(state, |db, state| {
        let tx = db.transaction()?;
        for key in ["public_domain", "tunnel_mode", "cf_token"] {
            set_setting(&tx, key, "")?;
        }
        tx.commit()?;
        *state.remote.tunnel.lock().unwrap() = Tunnel::default();
        Ok(Json(json!({"hostname":""})))
    })
    .await
}

fn socket(state: &Shared) -> PathBuf {
    state.data_dir.join("tailscale/tailscaled.sock")
}

fn tail_command(state: &Shared) -> Command {
    let mut cmd = command(&env::var("TAILSCALE").unwrap_or_else(|_| "tailscale".into()));
    cmd.arg("--socket").arg(socket(state));
    cmd
}

async fn tail_cli(state: &Shared, args: &[&str]) -> Option<Vec<u8>> {
    let mut cmd = tail_command(state);
    let mut child = cmd.args(args).stdout(Stdio::piped()).spawn().ok()?;
    let source = child.stdout.take()?;
    timeout(Duration::from_secs(20), async move {
        let mut bytes = Vec::new();
        source.take(1 << 20).read_to_end(&mut bytes).await.ok()?;
        child.wait().await.ok()?.success().then_some(bytes)
    })
    .await
    .ok()
    .flatten()
}

async fn tail_state(state: &Shared) -> Value {
    let (active, error, scheme) = {
        let mut tail = state.remote.tail.lock().await;
        if tail
            .daemon
            .as_mut()
            .is_some_and(|child| child.try_wait().ok().flatten().is_some())
        {
            tail.daemon = None;
        }
        (
            tail.daemon.is_some(),
            tail.error.clone(),
            if tail.scheme.is_empty() {
                "https"
            } else {
                tail.scheme
            },
        )
    };
    let mut data = json!({"available":true,"state":"off","loginUrl":"","name":"","ips":[],"url":"","error":error});
    if !active {
        return data;
    }
    let response = tail_cli(state, &["status", "--json"])
        .await
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .unwrap_or(Value::Null);
    let name = response["Self"]["DNSName"]
        .as_str()
        .unwrap_or("")
        .trim_end_matches('.');
    let login = response["AuthURL"].as_str().unwrap_or("");
    let status = match response["BackendState"].as_str() {
        Some("Running") => "connected",
        Some("NeedsLogin") => "login",
        _ if !login.is_empty() => "login",
        _ => "starting",
    };
    data["name"] = json!(name);
    data["ips"] = response["Self"]["TailscaleIPs"]
        .as_array()
        .map_or_else(|| json!([]), |v| json!(v));
    data["state"] = json!(status);
    if status == "login" {
        data["loginUrl"] = json!(login);
    }
    if status == "connected" && !name.is_empty() {
        data["url"] = json!(format!("{scheme}://{name}"));
    }
    data
}

async fn connect_tail(state: &Shared, key: Option<String>) {
    let mut tail = state.remote.tail.lock().await;
    if let Some(task) = tail.auth.take() {
        task.abort();
    }
    tail.error.clear();
    tail.scheme = "https";
    if tail
        .daemon
        .as_mut()
        .is_some_and(|child| child.try_wait().ok().flatten().is_some())
    {
        tail.daemon = None;
    }
    if tail.daemon.is_none() {
        let dir = state.data_dir.join("tailscale");
        if tokio::fs::create_dir_all(&dir).await.is_err() {
            tail.error = "could not create Tailscale state directory".into();
            return;
        }
        let result = command(&env::var("TAILSCALED").unwrap_or_else(|_| "tailscaled".into()))
            .arg("--tun=userspace-networking")
            .arg("--state")
            .arg(dir.join("tailscaled.state"))
            .arg("--socket")
            .arg(socket(state))
            .spawn();
        match result {
            Ok(child) => tail.daemon = Some(child),
            Err(_) => {
                tail.error = "Tailscale is not installed or could not start".into();
                return;
            }
        }
    }
    let state = state.clone();
    tail.auth = Some(tokio::spawn(async move {
        sleep(Duration::from_millis(1500)).await;
        let mut command = tail_command(&state);
        command.args(["up", "--hostname=nerdflix", "--accept-dns=false"]);
        let key_file = if let Some(key) = key {
            let mut tmp = match tempfile::NamedTempFile::new_in(state.data_dir.join("tailscale")) {
                Ok(file) => file,
                Err(_) => return,
            };
            if tmp.write_all(key.as_bytes()).is_err() {
                return;
            }
            command.arg(format!("--auth-key=file:{}", tmp.path().display()));
            Some(tmp)
        } else {
            None
        };
        let login = timeout(Duration::from_secs(600), command.status())
            .await
            .is_ok_and(|status| status.is_ok_and(|status| status.success()));
        drop(key_file);
        if !login {
            return;
        }
        let target = format!("http://127.0.0.1:{}", state.port);
        if tail_cli(&state, &["serve", "--bg", "--https=443", &target])
            .await
            .is_none()
        {
            state.remote.tail.lock().await.scheme = "http";
            if tail_cli(&state, &["serve", "--bg", "--http=80", &target])
                .await
                .is_none()
            {
                state.remote.tail.lock().await.error =
                    "Tailscale could not publish Nerdflix".into();
            }
        }
    }));
}

async fn tail_status(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    Ok(Json(tail_state(&state).await))
}

async fn tail_start(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let key = if let Some(value) = body.get("authKey").filter(|value| *value != "") {
        let key = value
            .as_str()
            .map(str::trim)
            .filter(|key| {
                key.strip_prefix("tskey-").is_some_and(|suffix| {
                    suffix.len() >= 10
                        && suffix
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
                })
            })
            .ok_or_else(|| {
                ApiError::bad("that does not look like a Tailscale auth key (tskey-...)")
            })?;
        Some(key.to_owned())
    } else {
        None
    };
    with_db(state.clone(), |db, _| {
        Ok(set_setting(db, "tailscale_on", "1")?)
    })
    .await?;
    connect_tail(&state, key).await;
    Ok(Json(tail_state(&state).await))
}

async fn tail_stop(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    with_db(state.clone(), |db, _| {
        Ok(set_setting(db, "tailscale_on", "")?)
    })
    .await?;
    {
        let mut tail = state.remote.tail.lock().await;
        if let Some(task) = tail.auth.take() {
            task.abort();
        }
        if tail.daemon.is_some() {
            let _ = tail_cli(&state, &["serve", "reset"]).await;
            let _ = tail_cli(&state, &["logout"]).await;
        }
        tail.daemon = None;
    }
    Ok(Json(tail_state(&state).await))
}

async fn pangolin_status(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
) -> ApiResult {
    admin_only(p)?;
    with_db(state, |db, _| {
        Ok(Json(
            json!({"url":setting(db,"pangolin_url")?.unwrap_or_default()}),
        ))
    })
    .await
}

async fn pangolin_set(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let raw = body["url"].as_str().unwrap_or("").trim();
    let url = if raw.is_empty() {
        String::new()
    } else {
        let input = if raw.contains("://") {
            raw.to_owned()
        } else {
            format!("https://{raw}")
        };
        let url=url::Url::parse(&input).map_err(|_|ApiError::bad("Enter the address Pangolin shows for the resource, such as https://name.tunneled.to"))?;
        if url.scheme() != "https" || url.host_str().is_none_or(|host| !host.contains('.')) {
            return Err(ApiError::bad(
                "Enter the https address Pangolin shows for the resource",
            ));
        }
        url.origin().ascii_serialization()
    };
    with_db(state, move |db, _| {
        set_setting(db, "pangolin_url", &url)?;
        Ok(Json(json!({"url":url})))
    })
    .await
}

async fn pg(
    key: &str,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let base = env::var("PANGOLIN_API")
        .ok()
        .filter(|url| !url.is_empty())
        .unwrap_or_else(|| "https://api.pangolin.net/v1".into());
    let request = CLIENT
        .request(
            method.clone(),
            format!("{}{path}", base.trim_end_matches('/')),
        )
        .bearer_auth(key)
        .timeout(Duration::from_secs(20))
        .header("content-type", "application/json");
    let request = if let Some(body) = body {
        request.json(&body)
    } else {
        request
    };
    let response = request
        .send()
        .await
        .map_err(|_| "Pangolin did not answer")?;
    let status = response.status();
    let bytes = crate::network::read(response, 4 << 20).await?;
    let mut result: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    if !status.is_success() || result["success"] == false {
        return Err(format!(
            "Pangolin {method} {path}: {}",
            result["message"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| format!("HTTP {}", status.as_u16()))
        ));
    }
    Ok(if result["data"].is_null() {
        result
    } else {
        result["data"].take()
    })
}

fn domains(result: &Value) -> &[Value] {
    result
        .as_array()
        .or_else(|| result["domains"].as_array())
        .map_or(&[], Vec::as_slice)
}

async fn pg_domain(key: &str, org: &str, host: &str, cf_key: &str) -> Result<String, String> {
    let list = pg(key, Method::GET, &format!("{org}/domains"), None).await?;
    let found = domains(&list)
        .iter()
        .find(|domain| domain["baseDomain"] == host);
    if let Some(domain) = found.filter(|domain| domain["verified"] == true) {
        return Ok(component(&domain["domainId"])?.into());
    }
    let (id, records, failed) = if let Some(domain) = found {
        let id = component(&domain["domainId"])?.to_owned();
        let result = pg(
            key,
            Method::GET,
            &format!("{org}/domain/{id}/dns-records"),
            None,
        )
        .await?;
        let records = result
            .as_array()
            .into_iter()
            .flatten()
            .filter(|record| record["recordType"] == "CNAME")
            .cloned()
            .collect::<Vec<_>>();
        (id, records, domain["failed"] == true)
    } else {
        let result = pg(
            key,
            Method::PUT,
            &format!("{org}/domain"),
            Some(json!({"type":"cname","baseDomain":host})),
        )
        .await?;
        (
            component(&result["domainId"])?.to_owned(),
            result["cnameRecords"]
                .as_array()
                .cloned()
                .unwrap_or_default(),
            false,
        )
    };
    let zone = zone(cf_key, host).await?;
    let zone = component(&zone["id"])?;
    let records_api = format!("/zones/{zone}/dns_records");
    for record in records {
        let name = record["baseDomain"]
            .as_str()
            .unwrap_or("")
            .trim_end_matches('.');
        let value = record["value"].as_str().unwrap_or("").trim_end_matches('.');
        if name.is_empty() || value.is_empty() || name.contains(['?', '&', '/']) {
            return Err("Pangolin returned an invalid DNS record".into());
        }
        let old = cf(
            cf_key,
            Method::GET,
            &format!("{records_api}?name={name}"),
            None,
        )
        .await?;
        for row in old
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| matches!(row["type"].as_str(), Some("A" | "AAAA" | "CNAME")))
        {
            cf(
                cf_key,
                Method::DELETE,
                &format!("{records_api}/{}", component(&row["id"])?),
                None,
            )
            .await?;
        }
        cf(
            cf_key,
            Method::POST,
            &records_api,
            Some(json!({"type":"CNAME","name":name,"content":value,"proxied":false,"ttl":60})),
        )
        .await?;
    }
    if failed {
        let _ = pg(
            key,
            Method::POST,
            &format!("{org}/domain/{id}/restart"),
            None,
        )
        .await;
    }
    for _ in 0..36 {
        let list = pg(key, Method::GET, &format!("{org}/domains"), None).await?;
        if domains(&list)
            .iter()
            .any(|d| d["domainId"] == id && d["verified"] == true)
        {
            return Ok(id);
        }
        sleep(Duration::from_secs(5)).await;
    }
    Err(format!(
        "Pangolin has not verified {host} yet. The DNS records are in place; try again in a few minutes."
    ))
}

fn pg_id(value: &Value) -> Result<String, String> {
    if let Some(id) = value.as_u64() {
        Ok(id.to_string())
    } else {
        component(value).map(str::to_owned)
    }
}

async fn pangolin_setup(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    static NAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$").unwrap());
    admin_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let text = |key: &str| body[key].as_str().unwrap_or("").trim();
    let key = text("apiKey");
    let org = text("orgId");
    if key.is_empty() || org.is_empty() {
        return Err(ApiError::bad(
            "Paste the Pangolin API key and the organization ID",
        ));
    }
    let org = format!(
        "/org/{}",
        percent_encoding::utf8_percent_encode(org, percent_encoding::NON_ALPHANUMERIC)
    );
    let host = text("hostname").to_ascii_lowercase();
    let name = text("name").to_ascii_lowercase();
    let (name, domain) = if host.is_empty() {
        if !NAME.is_match(&name) {
            return Err(ApiError::bad(
                "Name: letters, digits and dashes, such as nerdflix",
            ));
        }
        let list = pg(key, Method::GET, &format!("{org}/domains"), None)
            .await
            .map_err(ApiError::bad)?;
        let domain=domains(&list).first().ok_or_else(||ApiError::bad("Pangolin: this organization has no domain. Add one (or a provided domain) in the dashboard first."))?;
        (name, pg_id(&domain["domainId"]).map_err(ApiError::bad)?)
    } else {
        if !valid_hostname(&host) || host.split('.').count() < 3 {
            return Err(ApiError::bad(
                "Custom domain: a subdomain such as media.example.com",
            ));
        }
        let (current, saved) = with_db(state.clone(), |db, _| {
            Ok((
                setting(db, "direct_hostname")?,
                setting(db, "direct_cf_token")?,
            ))
        })
        .await?;
        let current = env::var("DIRECT_HOSTNAME").ok().or(current);
        if current.as_deref() == Some(host.as_str()) {
            return Err(ApiError::bad(
                "That name is used by direct access. Turn direct access off or pick another name.",
            ));
        }
        let cf_key = if text("cfToken").is_empty() {
            saved.unwrap_or_default()
        } else {
            text("cfToken").into()
        };
        if cf_key.is_empty() {
            return Err(ApiError::bad(
                "Custom domain needs a Cloudflare API token (Zone: DNS: Edit) to add the records",
            ));
        }
        let domain = pg_domain(key, &org, &host, &cf_key)
            .await
            .map_err(ApiError::bad)?;
        (
            if name.is_empty() {
                host.split('.').next().unwrap_or("nerdflix").into()
            } else {
                name
            },
            domain,
        )
    };
    let site = pg(
        key,
        Method::PUT,
        &format!("{org}/site"),
        Some(json!({"name":name,"type":"newt"})),
    )
    .await
    .map_err(ApiError::bad)?;
    let site_id = pg_id(&site["siteId"]).map_err(ApiError::bad)?;
    let result=async{
        let newt=site["newtId"].as_str().ok_or("Pangolin did not return site credentials")?;
        let secret=site["secret"].as_str().ok_or("Pangolin did not return site credentials")?;
        let resource=pg(key,Method::PUT,&format!("{org}/public-resource"),Some(json!({"name":name,"http":true,"domainId":domain,
            "protocol":"tcp","subdomain":host.is_empty().then_some(&name)}))).await?;
        let id=pg_id(&resource["resourceId"])?;
        pg(key,Method::PUT,&format!("/public-resource/{id}/target"),Some(json!({"siteId":site["siteId"],"ip":"server","port":8080,"method":"http"}))).await?;
        let mut notes=Vec::new();
        if pg(key,Method::POST,&format!("/resource/{id}"),Some(json!({"sso":false}))).await.is_err(){
            notes.push("Turn Platform SSO off for this resource in the Pangolin dashboard (Authentication).");
        }
        let endpoint=env::var("PANGOLIN_ENDPOINT").unwrap_or_else(|_|"https://app.pangolin.net".into());
        let quote=|s:&str|format!("'{}'",s.replace(char::from(39),"'\\''"));
        let config=format!("SITE_ID={}\nSITE_SECRET={}\nPANGOLIN_ENDPOINT={}\n",quote(newt),quote(secret),quote(&endpoint));
        let dir=state.data_dir.clone();
        tokio::task::spawn_blocking(move||->std::io::Result<()>{
            std::fs::create_dir_all(&dir)?;
            let mut tmp=tempfile::NamedTempFile::new_in(&dir)?;
            tmp.write_all(config.as_bytes())?;
            tmp.persist(dir.join("pangolin.env"))?;
            Ok(())
        }).await.map_err(|_|"could not write Pangolin connector configuration")?.map_err(|_|"could not write Pangolin connector configuration")?;
        let host=resource["fullDomain"].as_str().filter(|host|valid_hostname(host)).ok_or("Pangolin did not return a public hostname")?;
        Ok::<_,String>((format!("https://{host}"),notes))
    }.await;
    let (url, notes) = match result {
        Ok(result) => result,
        Err(error) => {
            let _ = pg(key, Method::DELETE, &format!("/site/{site_id}"), None).await;
            return Err(ApiError::bad(error));
        }
    };
    with_db(state, move |db, _| {
        set_setting(db, "pangolin_url", &url)?;
        Ok(Json(json!({"url":url,"notes":notes})))
    })
    .await
}

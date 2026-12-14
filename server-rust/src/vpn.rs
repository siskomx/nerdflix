use std::{
    ffi::OsString,
    io::Write,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::Duration,
};

use axum::{
    Extension, Json,
    extract::State,
    http::Method,
    routing::{delete, get, post, put},
};
use serde_json::{Value, json};
use tokio::{
    process::{Child, Command},
    task::JoinHandle,
};

use crate::{
    account::admin_only,
    auth::Principal,
    http::{Access, Api, ApiError, ApiResult, Shared},
};

const ADDRESS: SocketAddr =
    SocketAddr::new(std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), 18080);
const PROXY: &str = "http://127.0.0.1:18080";

#[derive(Default)]
pub struct Vpn(Mutex<Runtime>);

#[derive(Default)]
struct Runtime {
    child: Option<Child>,
    config: Option<(String, tempfile::NamedTempFile)>,
    stopping: bool,
}

pub fn routes(api: &mut Api) {
    api.route("/vpn", Method::GET, Access::Adults, get(status));
    api.route("/vpn", Method::PUT, Access::Adults, put(save));
    api.route("/vpn", Method::DELETE, Access::Adults, delete(clear));
    api.route("/vpn/test", Method::POST, Access::Adults, post(test));
}

fn binary(state: &crate::http::AppState) -> Option<OsString> {
    state
        .capabilities
        .platform_helpers
        .then(|| std::env::var_os("NERDFLIX_WIREPROXY"))
        .flatten()
        .filter(|path| !path.is_empty())
}

fn file(data: &Path) -> PathBuf {
    data.join("vpn.conf")
}

fn checked_config(text: &str) -> Result<(String, String), &'static str> {
    let text = text.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    if text.len() > 8000 || text.trim().is_empty() {
        return Err("Paste a WireGuard client configuration file");
    }
    let mut section = "";
    let mut groups = std::collections::HashSet::new();
    let mut keys = std::collections::HashMap::new();
    let mut normalized = String::new();
    for line in text.lines() {
        let line = line.split(['#', ';']).next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') {
            section = match line.to_ascii_lowercase().as_str() {
                "[interface]" => "Interface",
                "[peer]" => "Peer",
                _ => return Err("Only Interface and Peer sections are allowed"),
            };
            if !groups.insert(section) {
                return Err("Only one Interface and one Peer are allowed");
            }
            normalized.push_str(&format!("[{section}]\n"));
            continue;
        }
        let (key, val) = line
            .split_once('=')
            .ok_or("Invalid WireGuard configuration line")?;
        let value = val.trim();
        let canonical = match (section, key.trim().to_ascii_lowercase().as_str()) {
            ("Interface", "privatekey") => "PrivateKey",
            ("Interface", "address") => "Address",
            ("Interface", "dns") => "DNS",
            ("Interface", "mtu") => "MTU",
            ("Peer", "publickey") => "PublicKey",
            ("Peer", "presharedkey") => "PresharedKey",
            ("Peer", "allowedips") => "AllowedIPs",
            ("Peer", "endpoint") => "Endpoint",
            ("Peer", "persistentkeepalive") => "PersistentKeepalive",
            _ => return Err("Unsupported WireGuard directive"),
        };
        if value.is_empty()
            || value.chars().any(char::is_control)
            || keys.insert(canonical, value).is_some()
        {
            return Err("Invalid or duplicate WireGuard value");
        }
        normalized.push_str(&format!("{canonical} = {value}\n"));
    }
    use base64::{Engine, engine::general_purpose::STANDARD};
    if ["PrivateKey", "PublicKey"].iter().any(|key| {
        keys.get(key)
            .and_then(|key| STANDARD.decode(key).ok())
            .is_none_or(|key| key.len() != 32)
    }) {
        return Err("Valid private and public WireGuard keys are required");
    }
    if !keys.contains_key("Address") || !keys.contains_key("AllowedIPs") {
        return Err("Address and AllowedIPs are required");
    }
    let endpoint = keys.get("Endpoint").ok_or("An endpoint is required")?;
    let url =
        url::Url::parse(&format!("http://{endpoint}")).map_err(|_| "Invalid WireGuard endpoint")?;
    let port = endpoint
        .rsplit_once(':')
        .and_then(|(_, port)| port.parse::<u16>().ok());
    if !url.has_host()
        || port.is_none_or(|port| port == 0)
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Invalid WireGuard endpoint");
    }
    Ok((normalized, url.host_str().unwrap_or("").to_string()))
}

fn read_config(data: &Path) -> Option<(String, String)> {
    checked_config(&std::fs::read_to_string(file(data)).ok()?).ok()
}

fn store(data: &Path, text: &str) -> std::io::Result<()> {
    let mut output = tempfile::NamedTempFile::new_in(data)?;
    output.write_all(text.as_bytes())?;
    output.as_file().sync_all()?;
    output.persist(file(data))?;
    Ok(())
}

impl Vpn {
    pub fn proxy(&self) -> Option<&'static str> {
        let mut runtime = self.0.lock().ok()?;
        let child = runtime.child.as_mut()?;
        child.try_wait().ok()?.is_none().then_some(PROXY)
    }

    pub fn stop(&self) {
        if let Ok(mut runtime) = self.0.lock() {
            runtime.stopping = true;
            runtime.child = None;
            runtime.config = None;
        }
    }

    fn reload(&self, data: &Path, program: Option<OsString>) {
        let Ok(mut runtime) = self.0.lock() else {
            return;
        };
        if runtime.stopping {
            return;
        }
        let Some((program, (conf, _))) = program.zip(read_config(data)) else {
            runtime.child = None;
            runtime.config = None;
            return;
        };
        if runtime.config.as_ref().is_some_and(|(old, _)| old == &conf)
            && runtime
                .child
                .as_mut()
                .is_some_and(|child| child.try_wait().is_ok_and(|exit| exit.is_none()))
        {
            return;
        }
        runtime.child = None;
        runtime.config = None;
        // A separate instance may already own the configured loopback port.
        // Never treat an external, unverified listener as this host's tunnel.
        if std::net::TcpListener::bind(ADDRESS).is_err() {
            return;
        }
        let result: std::io::Result<_> = (|| {
            let mut config = tempfile::NamedTempFile::new_in(data)?;
            write!(config, "{conf}\n[http]\nBindAddress = {ADDRESS}\n")?;
            config.as_file().sync_all()?;
            let child = Command::new(program)
                .arg("-c")
                .arg(config.path())
                .env_clear()
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()?;
            Ok((child, config))
        })();
        if let Ok((child, config)) = result {
            runtime.child = Some(child);
            runtime.config = Some((conf, config));
        }
    }
}

pub fn worker(state: Shared) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        loop {
            tick.tick().await;
            if binary(&state).is_some() {
                state.vpn.reload(&state.data_dir, binary(&state));
            }
        }
    })
}

fn state_json(state: &crate::http::AppState) -> Value {
    let conf = read_config(&state.data_dir);
    json!({
        "configured":conf.is_some(),"running":state.vpn.proxy().is_some(),
        "endpoint":conf.map(|(_, endpoint)| endpoint),"unavailable":binary(state).is_none()
    })
}

async fn status(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    Ok(Json(state_json(&state)))
}

async fn save(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Json(body): Json<Value>,
) -> ApiResult {
    admin_only(p)?;
    let program = binary(&state).ok_or_else(|| ApiError::forbidden("Wireproxy is unavailable"))?;
    let (conf, _) = checked_config(body["config"].as_str().unwrap_or("")).map_err(ApiError::bad)?;
    tokio::task::spawn_blocking(move || {
        store(&state.data_dir, &conf).map_err(ApiError::internal)?;
        state.vpn.reload(&state.data_dir, Some(program));
        Ok(Json(state_json(&state)))
    })
    .await
    .map_err(ApiError::internal)?
}

async fn clear(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    match tokio::fs::remove_file(file(&state.data_dir)).await {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(ApiError::internal(error)),
    }
    state.vpn.reload(&state.data_dir, None);
    Ok(Json(state_json(&state)))
}

async fn test(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    let proxy = state
        .vpn
        .proxy()
        .ok_or_else(|| ApiError::upstream("The VPN is not running"))?;
    let proxy = reqwest::Proxy::all(proxy).map_err(ApiError::internal)?;
    let client = reqwest::Client::builder()
        .proxy(proxy)
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(ApiError::internal)?;
    let response = client
        .get("https://ipinfo.io/json")
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| ApiError::upstream("The VPN did not answer"))?;
    let bytes = crate::network::read(response, 20_000)
        .await
        .map_err(ApiError::upstream)?;
    let data: Value = serde_json::from_slice(&bytes)
        .map_err(|_| ApiError::upstream("Invalid VPN test response"))?;
    Ok(Json(
        json!({"ip":data["ip"].as_str().unwrap_or(""),"country":data["country"].as_str().unwrap_or("")}),
    ))
}

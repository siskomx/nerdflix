use std::{
    collections::HashMap,
    env,
    io::{Cursor, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Extension, Json,
    extract::{ConnectInfo, State},
    http::Method,
    routing::{delete, get, post},
};
use hyper_util::{
    rt::{TokioExecutor, TokioIo},
    server::conn::auto::Builder,
    service::TowerToHyperService,
};
use instant_acme::{
    Account, AuthorizationStatus, ChallengeType, Identifier, LetsEncrypt, NewAccount, NewOrder,
    OrderStatus, RetryPolicy,
};
use regex::Regex;
use rustls::ServerConfig;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    net::{TcpListener, UdpSocket},
    task::{JoinHandle, JoinSet},
    time::{sleep, timeout},
};
use tokio_rustls::TlsAcceptor;

use crate::{
    account::admin_only,
    admin::CLIENT,
    auth::{Principal, now_ms},
    db::{set_setting, setting},
    http::{self, Access, Api, ApiError, ApiResult, Shared, with_db},
    network,
    remote_access::{cf, valid_hostname, zone},
};

const RENEW_BEFORE: i64 = 30 * 86_400;

#[derive(Clone)]
struct Config {
    host: String,
    token: String,
    listen: SocketAddr,
    public: u16,
    staging: bool,
    automatic: bool,
    gateway: Option<Ipv4Addr>,
}

#[derive(Default)]
struct Status {
    address: String,
    host: String,
    forward: String,
    mapped: bool,
    last: Option<i64>,
}

pub struct Runtime {
    web: PathBuf,
    status: Arc<Mutex<Status>>,
    workers: Mutex<Vec<AbortOnDrop>>,
}

struct AbortOnDrop(JoinHandle<()>);
impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Clone)]
pub struct ConnectionClass;

impl Runtime {
    pub fn new(web: PathBuf) -> Self {
        Self {
            web,
            status: Arc::default(),
            workers: Mutex::default(),
        }
    }

    pub fn endpoint(&self) -> Option<String> {
        let status = self.status.lock().unwrap();
        (!status.address.is_empty()).then(|| status.address.clone())
    }

    fn status(&self) -> Value {
        let status = self.status.lock().unwrap();
        let mut value = json!({"enabled":!status.host.is_empty(),"hostname":status.host,"hasToken":!status.host.is_empty(),
            "fromEnv":from_env().is_some(),"address":status.address,"map":if status.forward.is_empty(){"starting"}else{&status.forward},"mapped":status.mapped});
        if let Some(last) = status.last {
            value["lastOutside"] = json!(last);
        }
        value
    }
}

pub fn routes(api: &mut Api) {
    api.route("/direct", Method::GET, Access::Profile, get(status));
    api.route("/direct", Method::POST, Access::Adults, post(enable));
    api.route("/direct", Method::DELETE, Access::Adults, delete(disable));
}

fn from_env() -> Option<(String, String)> {
    Some((
        env::var("DIRECT_HOSTNAME").ok().filter(|v| !v.is_empty())?,
        env::var("DIRECT_CF_TOKEN").ok().filter(|v| !v.is_empty())?,
    ))
}

fn options(state: &Shared, host: String, token: String) -> Config {
    let port = env::var("DIRECT_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|p| *p != 0)
        .unwrap_or(8443);
    let public = env::var("DIRECT_PUBLIC_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|p| *p != 0)
        .unwrap_or(port);
    let ip = env::var("DIRECT_BIND")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    let gateway = env::var("DIRECT_GATEWAY")
        .ok()
        .and_then(|v| v.parse().ok())
        .or_else(|| {
            let lan = state.public_url.as_deref()?;
            let url = url::Url::parse(lan).ok()?;
            let ip = url.host_str()?.parse::<Ipv4Addr>().ok()?;
            let [a, b, c, _] = ip.octets();
            Some(Ipv4Addr::new(a, b, c, 1))
        })
        .or_else(default_gateway);
    Config {
        host,
        token,
        listen: SocketAddr::new(ip, port),
        public,
        staging: env::var("DIRECT_ACME_STAGING").as_deref() == Ok("1"),
        automatic: env::var("DIRECT_PORTMAP").as_deref() != Ok("0"),
        gateway,
    }
}

fn configure(state: &Shared, config: Option<Config>) {
    let mut workers = state.direct.workers.lock().unwrap();
    workers.clear();
    let status = state.direct.status.clone();
    *status.lock().unwrap() = Status::default();
    let Some(config) = config else {
        return;
    };
    let address = if config.public == 443 {
        format!("https://{}", config.host)
    } else {
        format!("https://{}:{}", config.host, config.public)
    };
    *status.lock().unwrap() = Status {
        address,
        host: config.host.clone(),
        forward: "starting".into(),
        ..Status::default()
    };
    let dns = config.clone();
    workers.push(AbortOnDrop(tokio::spawn(async move {
        dns_loop(dns).await;
    })));
    if config.automatic {
        let map = config.clone();
        let map_status = status.clone();
        workers.push(AbortOnDrop(tokio::spawn(async move {
            map_loop(&map, map_status).await;
        })));
    }
    let folder = state.data_dir.join("direct");
    let app =
        http::router(state.clone(), state.direct.web.clone()).layer(Extension(ConnectionClass));
    workers.push(AbortOnDrop(tokio::spawn(async move {
        certificate_loop(config, folder, app, status).await;
    })));
}

pub fn start(state: &Shared) -> tokio::task::JoinHandle<()> {
    let state = state.clone();
    tokio::spawn(async move {
        let saved = with_db(state.clone(), |db, _| {
            Ok(setting(db, "direct_hostname")?.zip(setting(db, "direct_cf_token")?))
        })
        .await
        .ok()
        .flatten();
        if let Some((host, token)) = from_env()
            .or(saved)
            .filter(|(host, token)| valid_hostname(host) && !token.is_empty())
        {
            configure(&state, Some(options(&state, host, token)));
        }
    })
}

async fn status(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    Ok(Json(state.direct.status()))
}

async fn enable(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    static TOKEN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(cf[a-z]{2}_)?[a-zA-Z0-9_-]{40,}$").unwrap());
    admin_only(p)?;
    if from_env().is_some() {
        return Err(ApiError::bad(
            "direct access is set by DIRECT_HOSTNAME in the server's environment",
        ));
    }
    let body = body.map_or(Value::Null, |Json(body)| body);
    let host = body["hostname"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let token = body["apiToken"].as_str().unwrap_or("").trim().to_owned();
    if !valid_hostname(&host) {
        return Err(ApiError::bad(
            "Enter a full hostname such as media.example.com",
        ));
    }
    if !TOKEN.is_match(&token) {
        return Err(ApiError::bad(
            "That is not a Cloudflare API token (40+ characters, new ones start with cfut_). Create one at dash.cloudflare.com/profile/api-tokens with Zone: DNS: Edit and paste the whole token, not the Global API Key.",
        ));
    }
    zone(&token, &host).await.map_err(ApiError::bad)?;
    let (name, secret) = (host.clone(), token.clone());
    with_db(state.clone(), move |db, _| {
        let tx = db.transaction()?;
        set_setting(&tx, "direct_hostname", &name)?;
        set_setting(&tx, "direct_cf_token", &secret)?;
        tx.commit()?;
        Ok(())
    })
    .await?;
    configure(&state, Some(options(&state, host, token)));
    Ok(Json(state.direct.status()))
}

async fn disable(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    if from_env().is_some() {
        return Err(ApiError::bad(
            "direct access is set by DIRECT_HOSTNAME in the server's environment",
        ));
    }
    with_db(state.clone(), |db, _| {
        let tx = db.transaction()?;
        set_setting(&tx, "direct_hostname", "")?;
        set_setting(&tx, "direct_cf_token", "")?;
        tx.commit()?;
        Ok(())
    })
    .await?;
    configure(&state, None);
    Ok(Json(state.direct.status()))
}

async fn wan() -> Option<Ipv4Addr> {
    for endpoint in [
        "https://api.ipify.org",
        "https://ipv4.icanhazip.com",
        "https://checkip.amazonaws.com",
        "https://1.1.1.1/cdn-cgi/trace",
    ] {
        let Ok(response) = CLIENT
            .get(endpoint)
            .timeout(Duration::from_secs(5))
            .send()
            .await
        else {
            continue;
        };
        if !response.status().is_success() {
            continue;
        }
        let Ok(bytes) = network::read(response, 8192).await else {
            continue;
        };
        let text = String::from_utf8_lossy(&bytes);
        let ip = text.lines().find_map(|line| {
            line.strip_prefix("ip=")
                .unwrap_or(line)
                .trim()
                .parse::<Ipv4Addr>()
                .ok()
        });
        if let Some(ip) = ip.filter(|ip| network::public_ip(IpAddr::V4(*ip))) {
            return Some(ip);
        }
    }
    None
}

async fn update_dns(config: &Config) -> Result<(), String> {
    let address = wan()
        .await
        .ok_or("could not determine a public IPv4 address")?
        .to_string();
    let zone = zone(&config.token, &config.host).await?;
    let id = identifier(&zone["id"])?;
    let path = format!("/zones/{id}/dns_records");
    let records = cf(
        &config.token,
        Method::GET,
        &format!("{path}?name={}&type=A", config.host),
        None,
    )
    .await?;
    if records[0]["content"] == address && records[0]["proxied"] == false {
        return Ok(());
    }
    let body =
        Some(json!({"name":config.host,"type":"A","content":address,"ttl":120,"proxied":false}));
    if records[0].is_null() {
        cf(&config.token, Method::POST, &path, body).await?;
    } else {
        cf(
            &config.token,
            Method::PUT,
            &format!("{path}/{}", identifier(&records[0]["id"])?),
            body,
        )
        .await?;
    }
    Ok(())
}

async fn dns_loop(config: Config) {
    let mut interval = tokio::time::interval(Duration::from_secs(300));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        interval.tick().await;
        if update_dns(&config).await.is_err() {
            eprintln!("direct access: public DNS update failed");
        }
    }
}

fn identifier(value: &Value) -> Result<&str, String> {
    value
        .as_str()
        .filter(|value| {
            !value.is_empty()
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
        .ok_or_else(|| "invalid Cloudflare resource identifier".into())
}

#[derive(Serialize, Deserialize)]
struct Certificate {
    key: String,
    chain: String,
}

impl Certificate {
    fn remaining(&self, hostname: &str) -> Option<i64> {
        use x509_parser::prelude::*;
        let cert = rustls_pemfile::certs(&mut Cursor::new(self.chain.as_bytes()))
            .next()?
            .ok()?;
        let (_, cert) = parse_x509_certificate(cert.as_ref()).ok()?;
        let valid = cert
            .subject_alternative_name()
            .ok()
            .flatten()?
            .value
            .general_names
            .iter()
            .any(|name| matches!(name,GeneralName::DNSName(name) if *name==hostname));
        valid.then(|| cert.validity().not_after.timestamp() - (now_ms() / 1000))
    }

    fn tls(&self) -> anyhow::Result<Arc<ServerConfig>> {
        let certificates = rustls_pemfile::certs(&mut Cursor::new(self.chain.as_bytes()))
            .collect::<Result<_, _>>()?;
        let key = rustls_pemfile::private_key(&mut Cursor::new(self.key.as_bytes()))?
            .ok_or_else(|| anyhow::anyhow!("certificate key missing"))?;
        // Use an explicit provider because dependencies can enable other rustls backends.
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut config = ServerConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])?
            .with_no_client_auth()
            .with_single_cert(certificates, key)?;
        config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
        Ok(Arc::new(config))
    }
}

async fn read_cert(folder: &Path, mode: &str, host: &str) -> Option<Certificate> {
    let path = folder.join(host).join(mode).join("certificate.json");
    if let Some(cert) = tokio::fs::read(path)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Certificate>(&bytes).ok())
        && cert.remaining(host)? > 0
    {
        return Some(cert);
    }
    if tokio::fs::read_to_string(folder.join("mode.txt"))
        .await
        .ok()?
        .trim()
        != mode
    {
        return None;
    }
    let cert = Certificate {
        key: tokio::fs::read_to_string(folder.join("key.pem"))
            .await
            .ok()?,
        chain: tokio::fs::read_to_string(folder.join("cert.pem"))
            .await
            .ok()?,
    };
    (cert.remaining(host)? > 0).then_some(cert)
}

async fn persist(path: PathBuf, bytes: Vec<u8>) -> anyhow::Result<()> {
    tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
        let dir = path
            .parent()
            .ok_or_else(|| anyhow::anyhow!("invalid certificate directory"))?;
        std::fs::create_dir_all(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        file.write_all(&bytes)?;
        file.as_file().sync_all()?;
        file.persist(path)?;
        Ok(())
    })
    .await?
}

struct Txt {
    path: String,
    token: String,
}
impl Drop for Txt {
    fn drop(&mut self) {
        let (path, token) = (self.path.clone(), self.token.clone());
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = cf(&token, reqwest::Method::DELETE, &path, None).await;
            });
        }
    }
}

async fn issue(config: &Config, path: &Path) -> anyhow::Result<Certificate> {
    let zone = zone(&config.token, &config.host)
        .await
        .map_err(anyhow::Error::msg)?;
    let zone = identifier(&zone["id"]).map_err(anyhow::Error::msg)?;
    let file = path.join("account.json");
    let server = if config.staging {
        LetsEncrypt::Staging
    } else {
        LetsEncrypt::Production
    };
    let builder = Account::builder()?;
    let account = if let Ok(bytes) = tokio::fs::read(&file).await {
        builder
            .from_credentials(serde_json::from_slice(&bytes)?)
            .await?
    } else {
        let (account, credentials) = builder
            .create(
                &NewAccount {
                    contact: &[],
                    terms_of_service_agreed: true,
                    only_return_existing: false,
                },
                server.url().into(),
                None,
            )
            .await?;
        persist(file, serde_json::to_vec(&credentials)?).await?;
        account
    };
    let mut order = account
        .new_order(&NewOrder::new(&[Identifier::Dns(config.host.clone())]))
        .await?;
    let mut records = Vec::new();
    {
        let mut auth = order.authorizations();
        while let Some(auth) = auth.next().await {
            let mut auth = auth?;
            if auth.status == AuthorizationStatus::Valid {
                continue;
            }
            if auth.status != AuthorizationStatus::Pending {
                anyhow::bail!("ACME authorization refused");
            }
            let mut challenge = auth
                .challenge(ChallengeType::Dns01)
                .ok_or_else(|| anyhow::anyhow!("ACME DNS-01 challenge missing"))?;
            let route = format!("/zones/{zone}/dns_records");
            let record=cf(&config.token,reqwest::Method::POST,&route,Some(json!({"type":"TXT",
                "name":format!("_acme-challenge.{}",config.host),"content":challenge.key_authorization().dns_value(),"ttl":60})))
                .await.map_err(anyhow::Error::msg)?;
            let id = identifier(&record["id"]).map_err(anyhow::Error::msg)?;
            records.push(Txt {
                path: format!("{route}/{id}"),
                token: config.token.clone(),
            });
            sleep(Duration::from_secs(20)).await;
            challenge.set_ready().await?;
        }
    }
    if order.poll_ready(&RetryPolicy::default()).await? != OrderStatus::Ready {
        anyhow::bail!("ACME order not ready");
    }
    let key = order.finalize().await?;
    let chain = order.poll_certificate(&RetryPolicy::default()).await?;
    drop(records);
    Ok(Certificate { key, chain })
}

async fn certificate_loop(
    config: Config,
    folder: PathBuf,
    app: axum::Router,
    status: Arc<Mutex<Status>>,
) {
    let mode = if config.staging {
        "staging"
    } else {
        "production"
    };
    let dir = folder.join(&config.host).join(mode);
    let mut cached = read_cert(&folder, mode, &config.host).await;
    let tls = Arc::new(Mutex::new(None::<Arc<ServerConfig>>));
    let mut server: Option<AbortOnDrop> = None;
    loop {
        if server.as_ref().is_some_and(|server| server.0.is_finished()) {
            server = None;
        }
        if let Some(config) = cached.as_ref().and_then(|cert| cert.tls().ok()) {
            *tls.lock().unwrap() = Some(config);
        }
        if server.is_none() && tls.lock().unwrap().is_some() {
            let (app, tls, status) = (app.clone(), tls.clone(), status.clone());
            let address = config.listen;
            server = Some(AbortOnDrop(tokio::spawn(async move {
                serve(address, app, tls, status).await;
            })));
        }
        if cached
            .as_ref()
            .and_then(|cert| cert.remaining(&config.host))
            .is_none_or(|remain| remain <= RENEW_BEFORE)
        {
            match timeout(Duration::from_secs(240), issue(&config, &dir)).await {
                Ok(Ok(cert)) => {
                    if let Ok(bytes) = serde_json::to_vec(&cert) {
                        let _ = persist(dir.join("certificate.json"), bytes).await;
                    }
                    cached = Some(cert);
                    if server.is_none() {
                        continue;
                    }
                    if let Some(config) = cached.as_ref().and_then(|cert| cert.tls().ok()) {
                        *tls.lock().unwrap() = Some(config);
                    }
                }
                _ => eprintln!("direct access: certificate renewal failed"),
            }
        }
        sleep(Duration::from_secs(if server.is_some() {
            86_400
        } else {
            3600
        }))
        .await;
    }
}

#[derive(Default)]
struct Counter {
    open: usize,
    strikes: usize,
    since: Option<Instant>,
}
struct ConnectionGuard {
    ip: IpAddr,
    counters: Arc<Mutex<HashMap<IpAddr, Counter>>>,
}
impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        if let Some(counter) = self.counters.lock().unwrap().get_mut(&self.ip) {
            counter.open = counter.open.saturating_sub(1);
        }
    }
}

async fn serve(
    address: SocketAddr,
    app: axum::Router,
    tls: Arc<Mutex<Option<Arc<ServerConfig>>>>,
    status: Arc<Mutex<Status>>,
) {
    let Ok(listener) = TcpListener::bind(address).await else {
        eprintln!("direct access: could not bind HTTPS listener");
        return;
    };
    let mut tasks = JoinSet::new();
    let counters = Arc::new(Mutex::new(HashMap::<IpAddr, Counter>::new()));
    loop {
        let accepted = tokio::select! {
            accepted=listener.accept()=>accepted,
            _=tasks.join_next(),if !tasks.is_empty()=>continue,
        };
        let Ok((tcp, peer)) = accepted else {
            continue;
        };
        let ip = peer.ip();
        let public = network::public_ip(ip);
        let guard = if public {
            let mut counts = counters.lock().unwrap();
            if counts.len() >= 10_000 {
                counts.retain(|_, value| {
                    value.open > 0
                        || value
                            .since
                            .is_some_and(|since| since.elapsed() < Duration::from_secs(600))
                });
            }
            if counts.len() >= 10_000 && !counts.contains_key(&ip) {
                continue;
            }
            let value = counts.entry(ip).or_default();
            if value
                .since
                .is_none_or(|since| since.elapsed() >= Duration::from_secs(600))
            {
                value.strikes = 0;
                value.since = Some(Instant::now());
            }
            if value.open >= 40 || value.strikes > 10 {
                continue;
            }
            value.open += 1;
            Some(ConnectionGuard {
                ip,
                counters: counters.clone(),
            })
        } else {
            None
        };
        let Some(config) = tls.lock().unwrap().clone() else {
            continue;
        };
        let app = app.clone().layer(Extension(ConnectInfo(peer)));
        let status = status.clone();
        let counters = counters.clone();
        tasks.spawn(async move {
            let _guard = guard;
            let Ok(Ok(tls)) = timeout(
                Duration::from_secs(10),
                TlsAcceptor::from(config).accept(tcp),
            )
            .await
            else {
                if public && let Some(counter) = counters.lock().unwrap().get_mut(&ip) {
                    counter.strikes += 1;
                }
                return;
            };
            if public {
                status.lock().unwrap().last = Some(now_ms());
            }
            let builder = Builder::new(TokioExecutor::new());
            let _ = builder
                .serve_connection(TokioIo::new(tls), TowerToHyperService::new(app))
                .await;
        });
    }
}

fn default_gateway() -> Option<Ipv4Addr> {
    let routes = std::fs::read_to_string("/proc/net/route").ok()?;
    routes.lines().skip(1).find_map(|route| {
        let mut columns = route.split_whitespace().skip(1);
        let destination = columns.next()?;
        let address = u32::from_str_radix(columns.next()?, 16).ok()?;
        let flags = u16::from_str_radix(columns.next()?, 16).ok()?;
        (destination == "00000000" && address != 0 && flags & 3 == 3)
            .then(|| Ipv4Addr::from(address.to_le_bytes()))
    })
}

async fn pcp(gateway: Ipv4Addr, port: u16, nonce: [u8; 12], lifetime: u32) -> bool {
    async fn exchange(
        gateway: Ipv4Addr,
        port: u16,
        nonce: [u8; 12],
        lifetime: u32,
    ) -> Option<bool> {
        let socket = UdpSocket::bind("0.0.0.0:0").await.ok()?;
        socket.connect((gateway, 5351)).await.ok()?;
        let IpAddr::V4(local) = socket.local_addr().ok()?.ip() else {
            return None;
        };
        let mut request = [0; 64];
        request[..2].copy_from_slice(&[2, 1]);
        request[4..8].copy_from_slice(&lifetime.to_be_bytes());
        request[8..24].copy_from_slice(&local.to_ipv6_mapped().octets());
        request[24..36].copy_from_slice(&nonce);
        request[36] = 6;
        request[40..42].copy_from_slice(&port.to_be_bytes());
        request[42..44].copy_from_slice(&port.to_be_bytes());
        request[60] = 2; // PREFER_FAILURE requires the advertised port exactly.
        socket.send(&request).await.ok()?;
        let mut response = [0; 128];
        let size = timeout(Duration::from_secs(3), socket.recv(&mut response))
            .await
            .ok()?
            .ok()?;
        Some(
            size >= 60
                && response[..4] == [2, 0x81, 0, 0]
                && response[24..36] == nonce
                && response[36] == 6
                && response[40..42] == port.to_be_bytes()
                && response[42..44] == port.to_be_bytes(),
        )
    }
    exchange(gateway, port, nonce, lifetime)
        .await
        .unwrap_or_default()
}

async fn natpmp(gateway: Ipv4Addr, port: u16, lifetime: u32) -> Option<u16> {
    let socket = UdpSocket::bind("0.0.0.0:0").await.ok()?;
    socket.connect((gateway, 5351)).await.ok()?;
    let mut request = [0; 12];
    request[1] = 2;
    request[4..6].copy_from_slice(&port.to_be_bytes());
    request[6..8].copy_from_slice(&port.to_be_bytes());
    request[8..12].copy_from_slice(&lifetime.to_be_bytes());
    socket.send(&request).await.ok()?;
    let mut response = [0; 32];
    let read = timeout(Duration::from_secs(3), socket.recv(&mut response))
        .await
        .ok()?
        .ok()?;
    if read < 16 || response[..4] != [0, 130, 0, 0] {
        return None;
    }
    Some(u16::from_be_bytes(response[10..12].try_into().ok()?))
}

struct NatLease {
    gateway: Ipv4Addr,
    port: u16,
    pcp_nonce: Option<[u8; 12]>,
}
impl Drop for NatLease {
    fn drop(&mut self) {
        let (ip, port, nonce) = (self.gateway, self.port, self.pcp_nonce);
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                if let Some(nonce) = nonce {
                    pcp(ip, port, nonce, 0).await;
                } else {
                    let _ = natpmp(ip, port, 0).await;
                }
            });
        }
    }
}

async fn upnp(port: u16) -> Option<impl FnOnce() -> JoinHandle<()> + use<>> {
    use igd_next::{PortMappingProtocol, SearchOptions, aio::tokio::search_gateway};
    let mut options = SearchOptions::default();
    options.timeout = Some(Duration::from_secs(5));
    let gateway = search_gateway(options).await.ok()?;
    let route = UdpSocket::bind("0.0.0.0:0").await.ok()?;
    route.connect(gateway.addr).await.ok()?;
    let local = SocketAddr::new(route.local_addr().ok()?.ip(), port);
    gateway
        .add_port(PortMappingProtocol::TCP, port, local, 1800, "Nerdflix")
        .await
        .ok()?;
    Some(move || {
        tokio::spawn(async move {
            let _ = gateway.remove_port(PortMappingProtocol::TCP, port).await;
        })
    })
}

struct UpnpLease<F: FnOnce() -> JoinHandle<()>>(Option<F>);
impl<F: FnOnce() -> JoinHandle<()>> Drop for UpnpLease<F> {
    fn drop(&mut self) {
        if let Some(close) = self.0.take() {
            drop(close());
        }
    }
}

async fn map_loop(config: &Config, state: Arc<Mutex<Status>>) {
    let port = config.public;
    let nonce = rand::random::<[u8; 12]>();
    let mut pcp_lease = None;
    let mut pmp_lease = None;
    let mut upnp_lease = None;
    loop {
        let (via, mapped) = if let Some(gateway) = config.gateway {
            if pcp(gateway, port, nonce, 1800).await {
                pcp_lease.get_or_insert_with(|| NatLease {
                    gateway,
                    port,
                    pcp_nonce: Some(nonce),
                });
                ("pcp", true)
            } else if natpmp(gateway, port, 1800).await == Some(port) {
                pmp_lease.get_or_insert_with(|| NatLease {
                    gateway,
                    port,
                    pcp_nonce: None,
                });
                ("natpmp", true)
            } else {
                ("", false)
            }
        } else {
            ("", false)
        };
        let (via, mapped) = if mapped {
            (via, mapped)
        } else if let Some(close) = upnp(port).await {
            if upnp_lease.is_none() {
                upnp_lease = Some(UpnpLease(Some(close)));
            }
            ("upnp", true)
        } else {
            ("", false)
        };
        {
            let mut state = state.lock().unwrap();
            state.mapped = mapped;
            state.forward = if mapped {
                format!("ok via {via} (external {port})")
            } else {
                "failed: no answer (set up the router forward by hand if it has no UPnP / NAT-PMP)"
                    .into()
            };
        }
        sleep(Duration::from_secs(if mapped { 900 } else { 600 })).await;
    }
}

//! On-demand LAN discovery. Clients only see profile-scoped opaque handles,
//! never a general URL fetcher. No receiver receives library credentials.
use crate::{
    auth::Principal,
    http::{Access, Api, ApiError, ApiResult, Shared},
    playback,
};
use axum::{
    Extension, Json,
    extract::State,
    http::{HeaderMap, Method},
    routing::post,
};
use nerdflix_library_core::casting::{self as protocol, Action, Stream};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddrV4},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    net::UdpSocket,
    task::JoinSet,
    time::{timeout, timeout_at},
};
use url::Url;

#[derive(Debug, Clone, PartialEq)]
struct Endpoint {
    name: String,
    kind: &'static str,
    interface_ip: Ipv4Addr,
    url: Url,
    transport: Option<String>,
}

struct Playing {
    owner: String,
    profile: i64,
    sid: Option<String>,
    offset: f64,
    session: String,
}

struct Handle {
    profile: i64,
    endpoint: Endpoint,
    seen: Instant,
    playing: Arc<tokio::sync::Mutex<Option<Playing>>>,
}

#[derive(Default)]
struct Cache {
    handles: HashMap<String, Handle>,
    last_scan: Option<Instant>,
    results: Vec<Endpoint>,
}

#[derive(Default)]
pub struct Directory {
    cache: Mutex<Cache>,
    scan: tokio::sync::Mutex<()>,
}

impl Directory {
    pub fn clear(&self, profile: i64) {
        if let Ok(mut cache) = self.cache.lock() {
            cache.handles.retain(|_, d| d.profile != profile);
        }
    }
}

pub fn routes(api: &mut Api) {
    api.route(
        "/connect/discover",
        Method::POST,
        Access::Adults,
        post(discover),
    );
    api.route(
        "/connect/control",
        Method::POST,
        Access::Adults,
        post(control),
    );
}

fn local_only(peer: IpAddr) -> ApiResult<()> {
    let peer = peer.to_canonical();
    if peer.is_loopback()
        || matches!(peer,IpAddr::V4(ip) if ip.is_private())
        || matches!(peer,IpAddr::V6(ip) if ip.is_unique_local() || ip.is_unicast_link_local())
    {
        Ok(())
    } else {
        Err(ApiError::forbidden("Use Connect on your local network"))
    }
}

fn client() -> ApiResult<reqwest::Client> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(ApiError::internal)
}

fn networks() -> Vec<(Ipv4Addr, Ipv4Addr)> {
    let local = crate::http::private_lan_addresses();
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|i| match i.addr {
            if_addrs::IfAddr::V4(v) if local.contains(&v.ip) && !v.netmask.is_unspecified() => {
                Some((v.ip, v.netmask))
            }
            _ => None,
        })
        .take(8)
        .collect()
}
fn on_link(ip: Ipv4Addr, local: Ipv4Addr, mask: Ipv4Addr) -> bool {
    ip.is_private()
        && (ip & mask) == (local & mask)
        && (ip | mask) != Ipv4Addr::BROADCAST
        && ip != local
}
fn friendly(name: &str) -> String {
    name.trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(72)
        .collect()
}

fn description(xml: &str, location: &Url, ip: Ipv4Addr, local: Ipv4Addr) -> Option<Endpoint> {
    let tree = roxmltree::Document::parse(xml).ok()?;
    let root = tree.root_element();
    let device = root.descendants().find(|n| {
        n.has_tag_name("device")
            && n.children().any(|c| {
                c.has_tag_name("deviceType")
                    && c.text()
                        .unwrap_or("")
                        .trim()
                        .starts_with("urn:schemas-upnp-org:device:MediaRenderer:")
            })
    })?;
    let name = device
        .children()
        .find(|n| n.has_tag_name("friendlyName"))
        .and_then(|n| n.text())
        .map(friendly)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "DLNA TV".to_owned());
    let base = match root
        .children()
        .find(|n| n.has_tag_name("URLBase"))
        .and_then(|n| n.text())
    {
        Some(val) => Url::parse(val.trim()).ok()?,
        None => location.clone(),
    };
    if !protocol::same_receiver(&base, ip) {
        return None;
    }
    for service in device.descendants().filter(|n| n.has_tag_name("service")) {
        let field = |key: &str| {
            service
                .children()
                .find(|n| n.has_tag_name(key))
                .and_then(|n| n.text())
                .map(str::trim)
        };
        let Some(version) = field("serviceType").and_then(|s| s.strip_prefix(protocol::TRANSPORT))
        else {
            continue;
        };
        if !matches!(version, "1" | "2" | "3") {
            continue;
        }
        let url = base.join(field("controlURL")?).ok()?;
        if !protocol::same_receiver(&url, ip) {
            continue;
        }
        return Some(Endpoint {
            name,
            kind: "dlna",
            interface_ip: local,
            url,
            transport: Some(format!("{}{version}", protocol::TRANSPORT)),
        });
    }
    None
}

async fn small_body(mut res: reqwest::Response) -> Option<String> {
    let mut data = Vec::new();
    if !res.status().is_success() {
        return None;
    }
    while let Some(chunk) = res.chunk().await.ok()? {
        if data.len() + chunk.len() > 256 * 1024 {
            return None;
        }
        data.extend_from_slice(&chunk);
    }
    String::from_utf8(data).ok()
}

async fn ssdp(local: Ipv4Addr, mask: Ipv4Addr) -> Vec<(Url, Ipv4Addr, Ipv4Addr)> {
    let mut out = Vec::new();
    let Ok(sock) = UdpSocket::bind((local, 0)).await else {
        return out;
    };
    let group = SocketAddrV4::new(Ipv4Addr::new(239, 255, 255, 250), 1900);
    if sock
        .send_to(protocol::discovery(group).as_bytes(), group)
        .await
        .is_err()
    {
        return out;
    }
    let end = tokio::time::Instant::now() + Duration::from_millis(1550);
    let mut buf = [0; 8192];
    for _ in 0..128 {
        let Ok(Ok((n, addr))) = timeout_at(end, sock.recv_from(&mut buf)).await else {
            break;
        };
        let IpAddr::V4(ip) = addr.ip() else { continue };
        if on_link(ip, local, mask)
            && let Some(url) = protocol::location(&buf[..n], ip)
            && !out.iter().any(|(u, _, _)| u == &url)
        {
            out.push((url, ip, local));
            if out.len() >= 16 {
                break;
            }
        }
    }
    out
}

async fn scan(client: reqwest::Client) -> Vec<Endpoint> {
    let networks = networks();
    let apple = tokio::task::spawn_blocking(nerdflix_client::mdns::airplay_video);
    let mut replies = JoinSet::new();
    for &(ip, mask) in &networks {
        replies.spawn(ssdp(ip, mask));
    }
    let mut descriptions = JoinSet::new();
    let mut requested = std::collections::HashSet::new();
    while let Some(result) = replies.join_next().await {
        for (url, ip, local) in result.unwrap_or_default() {
            if requested.len() >= 24
                || !requested.insert(url.clone())
                || networks.iter().any(|(own, _)| *own == ip)
            {
                continue;
            }
            let client = client.clone();
            descriptions.spawn(async move {
                let res = client.get(url.clone()).send().await.ok()?;
                let body = small_body(res).await?;
                description(&body, &url, ip, local)
            });
        }
    }
    let mut out = Vec::new();
    while let Some(result) = descriptions.join_next().await {
        if let Ok(Some(device)) = result
            && !out.contains(&device)
        {
            out.push(device);
        }
    }
    for air in apple.await.unwrap_or_default() {
        let ip = *air.address.ip();
        if networks.iter().any(|(own, _)| *own == ip) {
            continue;
        }
        let Some(&(local, _)) = networks
            .iter()
            .find(|(addr, mask)| on_link(ip, *addr, *mask))
        else {
            continue;
        };
        let Ok(url) = Url::parse(&format!("http://{}/", air.address)) else {
            continue;
        };
        out.push(Endpoint {
            name: friendly(&air.name),
            kind: if air.roku { "roku" } else { "airplay" },
            interface_ip: local,
            url,
            transport: None,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn expired(d: &Handle) -> bool {
    let active = d.playing.try_lock().map(|s| s.is_some()).unwrap_or(true);
    d.seen.elapsed() > Duration::from_secs(if active { 21600 } else { 300 })
}

async fn discover(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Extension(peer): Extension<IpAddr>,
) -> ApiResult {
    local_only(peer)?;
    let dir = &state.receivers.1;
    let _scanning = dir
        .scan
        .try_lock()
        .map_err(|_| ApiError::rate("Already scanning. Try again shortly."))?;
    let refresh = dir
        .cache
        .lock()
        .map_err(ApiError::internal)?
        .last_scan
        .is_none_or(|t| t.elapsed() > Duration::from_secs(5));
    if refresh {
        let found = scan(client()?).await;
        let mut cache = dir.cache.lock().map_err(ApiError::internal)?;
        cache.results = found;
        cache.last_scan = Some(Instant::now());
    }
    let mut cache = dir.cache.lock().map_err(ApiError::internal)?;
    cache.handles.retain(|_, d| !expired(d));
    let mut devices = Vec::new();
    for endpoint in cache.results.clone() {
        let id = cache
            .handles
            .iter()
            .find(|(_, d)| d.profile == p.profile && d.endpoint == endpoint)
            .map(|(id, _)| id.clone())
            .unwrap_or_else(|| hex::encode(rand::random::<[u8; 16]>()));
        if cache.handles.len() >= 512 && !cache.handles.contains_key(&id) {
            break;
        }
        devices.push(json!({"id":id,"name":endpoint.name,"kind":endpoint.kind,"capabilities":["play","pause","resume","stop","seek"]}));
        // Each TV has one transport. Serialize commands across profiles and
        // retire the previous controller when another profile starts playback.
        let playing = cache
            .handles
            .values()
            .find(|d| d.endpoint.url == endpoint.url)
            .map(|d| d.playing.clone())
            .unwrap_or_default();
        cache
            .handles
            .entry(id)
            .or_insert_with(|| Handle {
                profile: p.profile,
                endpoint,
                seen: Instant::now(),
                playing,
            })
            .seen = Instant::now();
    }
    Ok(Json(json!({"devices":devices})))
}
async fn soap(
    client: &reqwest::Client,
    device: &Endpoint,
    service: &str,
    method: &str,
    args: &str,
) -> ApiResult<()> {
    let res = client
        .post(device.url.clone())
        .header("SOAPACTION", format!("\"{service}#{method}\""))
        .header("Content-Type", "text/xml; charset=\"utf-8\"")
        .body(protocol::soap(service, method, args))
        .send()
        .await
        .map_err(|_| ApiError::upstream("DLNA TV did not respond"))?;
    if !res.status().is_success() {
        return Err(ApiError::upstream(
            "DLNA TV rejected this command or media format",
        ));
    }
    let xml = small_body(res)
        .await
        .ok_or_else(|| ApiError::upstream("Invalid TV response"))?;
    let expected = format!("{method}Response");
    if !roxmltree::Document::parse(&xml)
        .is_ok_and(|doc| doc.descendants().any(|n| n.has_tag_name(expected.as_str())))
    {
        return Err(ApiError::upstream(
            "TV did not acknowledge the playback command",
        ));
    }
    Ok(())
}

async fn dispatch(
    client: &reqwest::Client,
    device: &Endpoint,
    session: &str,
    action: Action,
    stream: Option<&Stream>,
) -> ApiResult<()> {
    if let Some(service) = &device.transport {
        if let Some(stream) = stream {
            let set = |metadata| protocol::set_uri(stream, metadata);
            if soap(client, device, service, "SetAVTransportURI", &set(true))
                .await
                .is_err()
            {
                soap(client, device, service, "SetAVTransportURI", &set(false)).await?;
            }
        }
        let (method, args) = protocol::transport(action);
        soap(client, device, service, method, &args).await?;
        if let Some(s) = stream
            && s.start >= 1.0
        {
            // Seek is optional on a renderer. Failure here must not turn an
            // already playing handoff into a retry or stop the new stream.
            let (method, args) = protocol::transport(Action::Seek(s.start));
            let _ = soap(client, device, service, method, &args).await;
        }
    } else {
        let (path, body) = protocol::airplay(action, stream).ok_or_else(ApiError::missing)?;
        let url = device.url.join(&path).map_err(ApiError::internal)?;
        let response = client
            .post(url)
            .header("X-Apple-Session-ID", session)
            .header("Content-Type", "text/parameters")
            .body(body)
            .send()
            .await
            .map_err(|_| ApiError::upstream("AirPlay receiver did not respond"))?;
        if !response.status().is_success() {
            return Err(ApiError::upstream(
                "TV rejected direct AirPlay. Use Safari for paired AirPlay receivers.",
            ));
        }
        // Newer receivers can accept /play but ignore it without an authenticated
        // AirPlay session. Do not stop local playback on an empty 200 alone.
        if stream.is_some() {
            let url = device
                .url
                .join("/playback-info")
                .map_err(ApiError::internal)?;
            for _ in 0..3 {
                tokio::time::sleep(Duration::from_millis(450)).await;
                let Ok(info) = client
                    .get(url.clone())
                    .header("X-Apple-Session-ID", session)
                    .send()
                    .await
                else {
                    break;
                };
                if let Some(xml) = small_body(info).await
                    && airplay_ready(&xml)
                {
                    return Ok(());
                }
            }
            return Err(ApiError::upstream(
                "AirPlay playback was not confirmed. Try Safari or a paired Roku receiver.",
            ));
        }
    }
    Ok(())
}

fn airplay_ready(xml: &str) -> bool {
    // Apple XML plists include a public DOCTYPE. Skip it without loading a DTD.
    let Some((_, tail)) = xml.split_once("<plist") else {
        return false;
    };
    let plist = format!("<plist{tail}");
    roxmltree::Document::parse(&plist).is_ok_and(|doc| {
        doc.descendants().any(|n| {
            n.has_tag_name("key")
                && n.text() == Some("readyToPlay")
                && n.next_sibling_element()
                    .is_some_and(|v| v.has_tag_name("true"))
        })
    })
}

fn session_id() -> String {
    let mut bytes = rand::random::<[u8; 16]>();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let raw = hex::encode(bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &raw[..8],
        &raw[8..12],
        &raw[12..16],
        &raw[16..20],
        &raw[20..]
    )
}

async fn control(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Extension(peer): Extension<IpAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> ApiResult {
    local_only(peer)?;
    let action = protocol::action(&body)
        .ok_or_else(|| ApiError::bad("Choose a library title or a valid playback command"))?;
    let handle = body["target"].as_str().ok_or_else(ApiError::missing)?;
    let (device, lock) = {
        let mut cache = state.receivers.1.cache.lock().map_err(ApiError::internal)?;
        let d = cache
            .handles
            .get_mut(handle)
            .filter(|d| d.profile == p.profile && !expired(d))
            .ok_or_else(|| ApiError::not_found("Scan for this TV again"))?;
        d.seen = Instant::now();
        (d.endpoint.clone(), d.playing.clone())
    };
    let mut playing = lock
        .try_lock()
        .map_err(|_| ApiError::rate("A command is already in progress"))?;
    let client = client()?;
    if let Action::Play { id, start } = action {
        let offer = playback::offer(
            state.clone(),
            p,
            peer,
            id,
            headers,
            json!({"cast":true,"start":start}),
        )
        .await?;
        let offset = offer["start"].as_f64().unwrap_or(0.0);
        let sid = offer["sid"].as_str().map(str::to_owned);
        let session = session_id();
        let send = async {
            let mut url = Url::parse(offer["url"].as_str().ok_or_else(ApiError::missing)?)
                .map_err(ApiError::internal)?;
            if state.public_url.is_none() {
                url.set_ip_host(IpAddr::V4(device.interface_ip))
                    .map_err(|_| ApiError::bad("No LAN media address"))?;
            }
            if !matches!(url.scheme(), "http" | "https")
                || url.password().is_some()
                || !url.username().is_empty()
            {
                return Err(ApiError::bad("Invalid public media URL"));
            }
            let stream = Stream {
                url: url.to_string(),
                start: (start - offset).max(0.0),
                duration: (offer["duration"].as_f64().unwrap_or(0.0) - offset).max(0.0),
                hls: sid.is_some(),
            };
            dispatch(&client, &device, &session, action, Some(&stream)).await
        };
        if let Err(err) = timeout(Duration::from_secs(9), send)
            .await
            .unwrap_or_else(|_| Err(ApiError::upstream("TV did not confirm playback")))
        {
            if let Some(sid) = sid {
                state.playback.stop_user(&sid, p.profile);
            }
            return Err(err);
        }
        if let Some(old) = playing.replace(Playing {
            owner: handle.to_owned(),
            profile: p.profile,
            sid,
            offset,
            session,
        }) && let Some(sid) = old.sid
        {
            state.playback.stop_user(&sid, old.profile);
        }
    } else {
        let current = playing
            .as_ref()
            .filter(|session| session.owner == handle)
            .ok_or_else(|| ApiError::bad("Start playback on this TV first"))?;
        let action = match action {
            Action::Seek(t) if t < current.offset => {
                return Err(ApiError::bad("Cannot seek before the start of this stream"));
            }
            Action::Seek(t) => Action::Seek(t - current.offset),
            other => other,
        };
        dispatch(&client, &device, &current.session, action, None).await?;
        if action == Action::Stop
            && let Some(ended) = playing.take()
            && let Some(sid) = ended.sid
        {
            state.playback.stop_user(&sid, p.profile);
        }
    }
    Ok(Json(json!({"ok":true})))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn playback_requests_reach_a_local_receiver_without_library_credentials() {
        let router = axum::Router::new()
            .route(
                "/av",
                post(|headers: HeaderMap, xml: String| async move {
                    assert!(!headers.contains_key("authorization"));
                    let soap = headers["soapaction"].to_str().unwrap();
                    let method = soap.trim_matches('"').split_once('#').unwrap().1;
                    let doc = roxmltree::Document::parse(&xml).unwrap();
                    assert!(doc.descendants().any(|n| n.has_tag_name(method)));
                    if method == "SetAVTransportURI" {
                        assert!(xml.contains("exp=1&amp;sig=sample"));
                    }
                    format!("<u:{method}Response xmlns:u='{}1'/>", protocol::TRANSPORT)
                }),
            )
            .route(
                "/play",
                post(|headers: HeaderMap, body: String| async move {
                    assert!(!headers.contains_key("authorization"));
                    assert!(headers.contains_key("X-Apple-Session-ID"));
                    assert!(body.contains("Start-Position: 0.250000"));
                }),
            )
            .route(
                "/playback-info",
                axum::routing::get(|| async {
                    "<plist><dict><key>readyToPlay</key><true/></dict></plist>"
                }),
            );
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let stream = Stream {
            url: "https://example.org/movie?exp=1&sig=sample".into(),
            start: 30.0,
            duration: 120.0,
            hls: false,
        };
        let mut receiver = Endpoint {
            name: "Mock".into(),
            kind: "dlna",
            interface_ip: Ipv4Addr::LOCALHOST,
            url: Url::parse(&format!("http://{addr}/av")).unwrap(),
            transport: Some(format!("{}1", protocol::TRANSPORT)),
        };
        let play = Action::Play { id: 1, start: 30.0 };
        let http = client().unwrap();
        let session = session_id();
        dispatch(&http, &receiver, &session, play, Some(&stream))
            .await
            .unwrap();
        dispatch(&http, &receiver, &session, Action::Pause, None)
            .await
            .unwrap();
        receiver.transport = None;
        receiver.kind = "airplay";
        dispatch(&http, &receiver, &session, play, Some(&stream))
            .await
            .unwrap();
        server.abort();
    }

    #[test]
    fn parse_transport_and_reject_off_device_controls() {
        let ip = Ipv4Addr::new(10, 1, 1, 36);
        let url = Url::parse(&format!("http://{ip}:1400/device.xml")).unwrap();
        let xml = format!(
            "<root><device><deviceType>{}</deviceType><friendlyName>Test Room</friendlyName><serviceList><service><serviceType>{}1</serviceType><controlURL>/av</controlURL></service></serviceList></device></root>",
            protocol::RENDERER,
            protocol::TRANSPORT
        );
        let local = Ipv4Addr::new(10, 1, 1, 12);
        assert_eq!(
            description(&xml, &url, ip, local).unwrap().url.path(),
            "/av"
        );
        assert!(
            description(
                &xml.replace("/av", "http://example.org/av"),
                &url,
                ip,
                local
            )
            .is_none()
        );
        assert!(airplay_ready(
            "<plist><dict><key>readyToPlay</key><true/></dict></plist>"
        ));
        assert!(!airplay_ready(
            "<plist><dict><key>readyToPlay</key><false/></dict></plist>"
        ));
    }
}

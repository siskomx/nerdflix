use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::Read,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use axum::{
    Extension, Json,
    body::Body,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use nerdflix_library_core::live_selection::{categories, is_radio};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use regex::Regex;
use rusqlite::{Connection, params, params_from_iter, types::Value as SqlValue};
use serde::Deserialize;
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use url::Url;

use crate::{
    account::library_only,
    auth::{Principal, now_ms},
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
    live_transport::Transport,
    network,
    playback::{LiveError, LiveOptions},
    relay::Relay,
    tv,
};

static M3U_FIELD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"([\w-]+)="([^"]*)""#).unwrap());
static HDHR_REF: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9]{1,4}(?:\.[0-9]{1,3})?$").unwrap());
static XMLTV_ITEM: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<programme\b[^>]*>.*?</programme>").unwrap());
static XMLTV_CHANNEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<channel\b[^>]*>.*?</channel>").unwrap());
static NAME_NOISE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\(.*?\)|\[.*?\]|\b(hd|sd|fhd|uhd|tv|television|channel|canal)\b").unwrap()
});
static XMLTV_TIME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([0-9]{12}(?:[0-9]{2})?)\s*([+-][0-9]{4})?$").unwrap());

pub fn routes(api: &mut Api) {
    use Access::Adults;
    api.route("/live/sources", Method::GET, Adults, get(sources));
    api.route(
        "/live/sources",
        Method::POST,
        Adults,
        post(add_source).layer(DefaultBodyLimit::max(32 << 20)),
    );
    api.route(
        "/live/sources/{id}",
        Method::PUT,
        Adults,
        put(update_source),
    );
    api.route(
        "/live/sources/{id}",
        Method::DELETE,
        Adults,
        delete(remove_source),
    );
    api.route(
        "/live/sources/{id}/refresh",
        Method::POST,
        Adults,
        post(refresh),
    );
    api.route("/live/channels", Method::GET, Adults, get(channels));
    api.route(
        "/live/channels/{id}",
        Method::PUT,
        Adults,
        put(update_channel),
    );
    api.route("/live/guide", Method::GET, Adults, get(guide));
    api.route("/live/check", Method::POST, Adults, post(check_channels));
    api.route("/live/discover", Method::POST, Adults, post(discover));
    api.route(
        "/live/channels/{id}/playback",
        Method::POST,
        Adults,
        post(playback),
    );
    api.route(
        "/stream/live/{id}/channel.ts",
        Method::GET,
        Access::Public,
        get(transport_stream),
    );
    api.route(
        "/live/channels/{id}/nowplaying",
        Method::GET,
        Adults,
        get(now_playing),
    );
    api.route("/live/radio/check", Method::POST, Adults, post(check_radio));
}

const CHANNEL_USES_VPN: &str = "(s.use_vpn <> 0 OR c.use_vpn <> 0)";
const STREAM_FIELDS: &str = "c.id,c.ref,c.stream_url,c.grp,c.source_id,c.hidden,c.name,
    c.use_vpn AS channel_vpn,s.use_vpn AS source_vpn,s.type,s.url,s.username,s.password,
    s.max_conn,s.public_streams";

pub struct Stream {
    pub url: Url,
    pub trusted: Option<String>,
    pub proxy: Option<&'static str>,
    pub source: i64,
    pub max: usize,
    radio: bool,
    plain: bool,
    public_streams: bool,
}

fn stream_url(row: &Value) -> ApiResult<Stream> {
    let unavailable = || ApiError::forbidden("this channel has no stream");
    let base = network::http_url(row["url"].as_str().unwrap_or("")).ok();
    let trusted = base.as_ref().and_then(Url::host_str).map(str::to_owned);
    let reference = row["ref"].as_str().unwrap_or("");
    let radio = row["grp"].as_str().is_some_and(is_radio);
    let plain = row["type"] == "m3u";
    let url = match row["type"].as_str() {
        Some("hdhomerun") if HDHR_REF.is_match(reference) => {
            let base = base.ok_or_else(unavailable)?;
            if base.path().len() > 1 {
                format!(
                    "{}{}{}/auto/v{reference}",
                    base.origin().ascii_serialization(),
                    base.path().trim_end_matches('/'),
                    ""
                )
            } else {
                format!(
                    "http://{}:5004/auto/v{reference}",
                    base.host_str().ok_or_else(unavailable)?
                )
            }
        }
        Some("xtream")
            if (1..=12).contains(&reference.len())
                && reference.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            let user =
                utf8_percent_encode(row["username"].as_str().unwrap_or(""), NON_ALPHANUMERIC);
            let password =
                utf8_percent_encode(row["password"].as_str().unwrap_or(""), NON_ALPHANUMERIC);
            format!(
                "{}/live/{user}/{password}/{reference}.ts",
                row["url"].as_str().ok_or_else(unavailable)?
            )
        }
        Some("m3u") => row["stream_url"]
            .as_str()
            .ok_or_else(unavailable)?
            .to_owned(),
        _ => return Err(unavailable()),
    };
    let url = network::http_url(&url)
        .map_err(|_| ApiError::forbidden("stream address is not allowed"))?;
    let max = row["max_conn"]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .or_else(|| {
            std::env::var("LIVE_MAX_PER_SOURCE")
                .ok()
                .and_then(|value| value.parse().ok())
        })
        .unwrap_or(2)
        .max(1);
    Ok(Stream {
        url,
        trusted,
        proxy: None,
        source: row["source_id"].as_i64().unwrap_or(0),
        max,
        radio,
        plain,
        public_streams: row["public_streams"] == 1,
    })
}

pub async fn resolve(state: Shared, id: i64) -> ApiResult<Stream> {
    resolve_channel(state, id, true).await
}

async fn resolve_channel(state: Shared, id: i64, include_hidden: bool) -> ApiResult<Stream> {
    let row = with_db(state.clone(), move |db, _| {
        rows(
            db,
            &format!(
                "SELECT {STREAM_FIELDS}, {CHANNEL_USES_VPN} AS via_vpn
                FROM live_channels c JOIN live_sources s ON s.id=c.source_id
                WHERE c.id=?1 AND s.enabled=1 AND (?2 OR c.hidden=0)"
            ),
            params![id, include_hidden],
        )?
        .pop()
        .ok_or_else(ApiError::missing)
    })
    .await?;
    let mut stream = stream_url(&row)?;
    if row["via_vpn"] == 1 {
        stream.proxy = Some(
            state
                .vpn
                .proxy()
                .ok_or_else(|| ApiError::upstream("The VPN for this channel is unavailable"))?,
        );
        stream.trusted = None;
    }
    network::client_via(
        &stream.url,
        stream.trusted.as_deref(),
        Duration::from_secs(5),
        stream.proxy,
    )
    .await
    .map_err(|_| ApiError::forbidden("stream address is not allowed"))?;
    Ok(stream)
}

async fn playback(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    lan: Option<Extension<crate::host_listener::LanClient>>,
    body: Option<Json<Value>>,
) -> ApiResult<Response> {
    let lan = lan.is_some();
    let stream = resolve_channel(state.clone(), id, !lan).await?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    if !state.capabilities.transcode
        && body["transport"] == "mpegts"
        && body["audio"].is_null()
        && body["sub"].is_null()
        && !(body["direct"] == true && stream.radio)
    {
        let exp = now_ms() / 1000 + 120;
        let sig = state.auth.sign_live_transport(p, id, exp);
        if body["preview"] != true {
            note_view(&state, p.profile, id).await;
        }
        return Ok(Json(json!({
            "mode":"direct","live":true,"url":format!("/api/stream/live/{id}/channel.ts?exp={exp}&sig={sig}")
        })).into_response());
    }
    if let Some(replace) = body["replace"].as_str().filter(|_| !lan) {
        state.playback.stop_user(replace, p.profile);
    }
    if body["direct"] == true
        && stream.plain
        && stream.proxy.is_none()
        && ((!lan && stream.radio) || stream.public_streams && network::host_is_public(&stream.url))
        && stream.url.query().is_none()
        && stream.url.fragment().is_none()
    {
        if lan && stream.trusted.as_deref() == stream.url.host_str() {
            network::client_for(&stream.url, None, Duration::from_secs(5))
                .await
                .map_err(|_| ApiError::forbidden("stream address is not public"))?;
        }
        if body["preview"] != true {
            note_view(&state, p.profile, id).await;
        }
        return Ok(Json(
            json!({"mode":"direct","live":true,"url":stream.url.as_str(),"sid":null,
            "audioTracks":[],"subTracks":[],"audioSel":null,"subSel":null}),
        )
        .into_response());
    }
    if lan || !state.capabilities.transcode {
        return Err(ApiError::forbidden(
            "this host can play live TV only in a client with direct MPEG-TS support",
        ));
    }
    let track = |key: &str| body[key].as_i64().filter(|index| (0..64).contains(index));
    let opts = LiveOptions {
        source: stream.source,
        maximum: stream.max,
        audio: track("audio"),
        subtitle: track("sub"),
    };
    let relay = Relay::start_via(stream.url, stream.trusted, stream.proxy)
        .await
        .map_err(ApiError::internal)?;
    match state.playback.live(relay, opts).await {
        Ok(result) => {
            crate::playback::claim(&state, result["sid"].as_str().unwrap_or(""), p).await?;
            if body["preview"] != true {
                note_view(&state, p.profile, id).await;
            }
            Ok(Json(result).into_response())
        }
        Err(LiveError::Busy) => Ok((
            StatusCode::CONFLICT,
            Json(json!({"error":"all tuners busy"})),
        )
            .into_response()),
        Err(LiveError::NoSignal) => Err(ApiError::upstream("the channel did not start")),
    }
}

#[derive(Deserialize)]
struct TransportTicket {
    exp: i64,
    sig: String,
}

async fn transport_stream(
    State(state): State<Shared>,
    Path(id): Path<i64>,
    Query(ticket): Query<TransportTicket>,
    lan: Option<Extension<crate::host_listener::LanClient>>,
    method: Method,
) -> ApiResult<Response> {
    let device = crate::auth::link_of(&ticket.sig);
    let signed = with_db(state.clone(), move |db, state| {
        Ok(state
            .auth
            .verify_live_transport(db, id, ticket.exp, &ticket.sig)?)
    })
    .await?;
    if state.capabilities.transcode || !signed {
        return Err(ApiError::forbidden("invalid live stream ticket"));
    }
    if method != Method::GET {
        return Ok(StatusCode::METHOD_NOT_ALLOWED.into_response());
    }
    let stream = resolve_channel(state.clone(), id, lan.is_none()).await?;
    let Some(tuner) = state.playback.reserve_tuner(stream.source, stream.max) else {
        return Ok((
            StatusCode::CONFLICT,
            Json(json!({"error":"all tuners busy"})),
        )
            .into_response());
    };
    let (mut transport, first) = tokio::time::timeout(Duration::from_secs(10), async {
        let mut transport = Transport::open(stream).await?;
        let first = transport
            .packets()
            .await?
            .ok_or("the tuner sent no MPEG transport stream")?;
        Ok::<_, &'static str>((transport, first))
    })
    .await
    .map_err(|_| ApiError::upstream("the tuner did not respond in time"))?
    .map_err(ApiError::upstream)?;
    let stream = async_stream::stream! {
        let _tuner = tuner;
        yield Ok(first);
        let mut checked = std::time::Instant::now();
        loop {
            // A live stream has no end of its own, so notice when its device is revoked.
            if let Some(link) = device && checked.elapsed() >= Duration::from_secs(5) {
                let paired = with_db(state.clone(), move |db, _| Ok(crate::auth::link_active(db, link)?));
                if !matches!(paired.await, Ok(true)) {
                    break;
                }
                checked = std::time::Instant::now();
            }
            match transport.packets().await {
                Ok(Some(bytes)) => yield Ok(bytes),
                Ok(None) => break,
                Err(message) => {
                    yield Err(std::io::Error::other(message));
                    break;
                }
            }
        }
    };
    Ok((
        [
            ("content-type", "video/mp2t"),
            ("cache-control", "private, no-store"),
        ],
        Body::from_stream(stream),
    )
        .into_response())
}

async fn icy_title(stream: Stream) -> Option<String> {
    let mut headers = HeaderMap::new();
    headers.insert("icy-metadata", HeaderValue::from_static("1"));
    let mut response = network::get_via(
        stream.url,
        headers,
        stream.trusted.as_deref(),
        Duration::from_secs(6),
        stream.proxy,
    )
    .await
    .ok()?;
    let interval = response
        .headers()
        .get("icy-metaint")?
        .to_str()
        .ok()?
        .parse::<usize>()
        .ok()?;
    if interval == 0 || interval > 1 << 20 {
        return None;
    }
    let mut buffer = Vec::new();
    while buffer.len() <= interval {
        buffer.extend(response.chunk().await.ok()??);
    }
    let length = usize::from(buffer[interval]) * 16;
    if length == 0 {
        return None;
    }
    let end = interval + 1 + length;
    while buffer.len() < end {
        buffer.extend(response.chunk().await.ok()??);
    }
    let meta = String::from_utf8_lossy(&buffer[interval + 1..end]);
    let title = meta
        .split_once("StreamTitle='")?
        .1
        .split_once("';")?
        .0
        .trim();
    (!title.is_empty()).then(|| title.chars().take(400).collect())
}

async fn now_playing(State(state): State<Shared>, Path(id): Path<i64>) -> ApiResult {
    let radio = with_db(state.clone(), move |db, _| {
        Ok(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM live_channels WHERE id=? AND live_is_radio(grp))",
            [id],
            |row| row.get::<_, bool>(0),
        )?)
    })
    .await?;
    let title = if radio {
        if let Ok(stream) = resolve(state, id).await {
            tokio::time::timeout(Duration::from_secs(8), icy_title(stream))
                .await
                .ok()
                .flatten()
        } else {
            None
        }
    } else {
        None
    };
    Ok(Json(json!({"title":title})))
}

async fn check_radio(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    let _permit = state.live_health.try_start()?;
    let radios = with_db(state.clone(), |db, _| {
        let mut query = db.prepare(
            "SELECT c.id FROM live_channels c JOIN live_sources s ON s.id=c.source_id
             WHERE c.hidden IN (0, 2) AND s.enabled=1 AND live_is_radio(c.grp) ORDER BY c.id",
        )?;
        Ok(query
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<i64>, _>>()?)
    })
    .await?;
    let (checked, hidden) = scan_health(state, radios, 1).await?;
    Ok(Json(json!({"checked":checked,"hidden":hidden})))
}

fn discover_reply(packet: &[u8], address: std::net::SocketAddr) -> Option<Url> {
    if packet.len() < 8 || packet[..2] != [0, 3] {
        return None;
    }
    let end = 4 + u16::from_be_bytes(packet[2..4].try_into().ok()?) as usize;
    if end + 4 != packet.len()
        || crc32fast::hash(&packet[..end]) != u32::from_le_bytes(packet[end..].try_into().ok()?)
    {
        return None;
    }
    let mut i = 4;
    while i + 2 <= end {
        let tag = packet[i];
        let short = packet[i + 1];
        i += 2;
        let length = if short & 0x80 != 0 {
            let high = *packet.get(i)? as usize;
            i += 1;
            usize::from(short & 0x7f) | (high << 7)
        } else {
            usize::from(short)
        };
        if i + length > end {
            return None;
        }
        if tag == 0x2a {
            let raw = std::str::from_utf8(&packet[i..i + length]).ok()?;
            let url = network::http_url(raw).ok()?;
            if url.scheme() == "http"
                && url.host_str()?.parse::<std::net::IpAddr>().ok()? == address.ip()
                && url.path() == "/"
                && url.query().is_none()
            {
                return Some(url);
            }
            return None;
        }
        i += length;
    }
    None
}

async fn discover(Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    let Ok(socket) = tokio::net::UdpSocket::bind("0.0.0.0:0").await else {
        return Ok(Json(json!([])));
    };
    let message = [0, 2, 0, 12, 1, 4, 0, 0, 0, 1, 2, 4, 255, 255, 255, 255];
    let mut packet = message.to_vec();
    packet.extend(crc32fast::hash(&message).to_le_bytes());
    let mut replies = HashSet::new();
    if socket.set_broadcast(true).is_ok()
        && socket
            .send_to(&packet, "255.255.255.255:65001")
            .await
            .is_ok()
    {
        let _ = tokio::time::timeout(Duration::from_millis(1500), async {
            let mut data = [0; 8192];
            while let Ok((n, from)) = socket.recv_from(&mut data).await {
                if let Some(url) = discover_reply(&data[..n], from) {
                    replies.insert(url);
                }
                if replies.len() >= 32 {
                    break;
                }
            }
        })
        .await;
    }
    let mut devices = Vec::new();
    for url in replies {
        let base = url.as_str().trim_end_matches('/');
        if let Ok(api) = feed_url(base, "discover.json")
            && let Ok(info) = read_json(api, url.host_str(), 3, 1 << 20, None).await
        {
            if info["DeviceID"].is_null()
                && info["ModelNumber"].is_null()
                && info["FriendlyName"].is_null()
            {
                continue;
            }
            devices.push(json!({"name":string(&info["FriendlyName"],60).unwrap_or_else(||"HDHomeRun".into()),
                    "model":string(&info["ModelNumber"],40).unwrap_or_default(),"deviceId":string(&info["DeviceID"],16).unwrap_or_default(),
                    "tuners":positive(&info["TunerCount"]).unwrap_or(2),"baseUrl":base,"deviceAuth":string(&info["DeviceAuth"],200).unwrap_or_default()}));
        }
    }
    Ok(Json(json!(devices)))
}

fn string(value: &Value, max: usize) -> Option<String> {
    value
        .as_str()
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(max).collect())
}

fn trimmed(value: &Value, max: usize) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(max).collect())
}

fn scalar(value: &Value, max: usize) -> Option<String> {
    string(value, max).or_else(|| {
        value
            .as_number()
            .map(|n| n.to_string().chars().take(max).collect())
    })
}

fn positive(value: &Value) -> Option<i64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|n| n.is_finite() && *n >= 1.0)
        .map(|n| n as i64)
}

fn normalize(raw: &Value, kind: &str) -> Result<String, &'static str> {
    let raw = raw.as_str().unwrap_or("").trim();
    if raw.is_empty() || raw.len() > 500 {
        return Err("url required");
    }
    let raw = if kind == "hdhomerun" && !raw.contains("://") {
        format!("http://{raw}")
    } else {
        raw.into()
    };
    let mut url = Url::parse(&raw).map_err(|_| "bad url")?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("url must be http or https");
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("put credentials in the username/password fields, not the url");
    }
    url.set_fragment(None);
    Ok(url.as_str().trim_end_matches('/').into())
}

fn guide_url(raw: &Value) -> ApiResult<Option<String>> {
    if raw.as_str().is_some_and(|value| !value.trim().is_empty()) {
        Ok(Some(normalize(raw, "m3u").map_err(|error| {
            ApiError::bad(format!("guide {error}"))
        })?))
    } else {
        Ok(None)
    }
}

fn source_json(r: &Value) -> Value {
    json!({"id":r["id"],"type":r["type"],"name":r["name"],"url":r["url"],"enabled":r["enabled"]!=0,
        "hasCredentials":r["username"].as_str().is_some_and(|s|!s.is_empty())||r["password"].as_str().is_some_and(|s|!s.is_empty()),
        "hasGuide":!r["epg_url"].is_null()||r["type"]=="xtream"||r["type"]=="hdhomerun",
        "refreshedAt":r["refreshed_at"],"channels":r["n"],"epgUrl":r["epg_url"],"maxConn":r["max_conn"],"vpn":r["use_vpn"]==1,"publicStreams":r["public_streams"]==1})
}

fn source_rows(db: &Connection, id: Option<i64>) -> ApiResult<Vec<Value>> {
    Ok(rows(db,"SELECT s.*,(SELECT count(*) FROM live_channels c WHERE c.source_id=s.id)n FROM live_sources s
        WHERE (?1 IS NULL OR s.id=?1) ORDER BY s.id",[id])?)
}

fn source_row(db: &Connection, id: i64) -> ApiResult<Value> {
    source_rows(db, Some(id))?
        .pop()
        .ok_or_else(ApiError::missing)
}

async fn sources(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    with_db(state, |db, _| {
        Ok(Json(json!(
            source_rows(db, None)?
                .iter()
                .map(source_json)
                .collect::<Vec<_>>()
        )))
    })
    .await
}

async fn add_source(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let kind = body["type"]
        .as_str()
        .filter(|kind| matches!(*kind, "hdhomerun" | "xtream" | "m3u"))
        .ok_or_else(|| ApiError::bad("bad type"))?
        .to_owned();
    let name = trimmed(&body["name"], 60).ok_or_else(|| ApiError::bad("name required"))?;
    let content = body["content"]
        .as_str()
        .filter(|content| kind == "m3u" && !content.trim().is_empty());
    if content.is_some_and(|content| content.len() > 30_000_000) {
        return Err(ApiError::bad("list is too large"));
    }
    let url = if content.is_some() && body["url"].as_str().is_none_or(str::is_empty) {
        "upload://pasted".into()
    } else {
        normalize(&body["url"], &kind).map_err(ApiError::bad)?
    };
    let content = content.map(str::to_owned);
    let epg = guide_url(&body["epgUrl"])?;
    let user = string(&body["username"], 200);
    let password = string(&body["password"], 200);
    if kind == "xtream" && (user.is_none() || password.is_none()) {
        return Err(ApiError::bad("xtream needs username and password"));
    }
    let vpn = body["vpn"].as_bool().unwrap_or(false);
    let public_streams = body["publicStreams"] == true && kind == "m3u" && !vpn;
    with_db(state,move|db,_|{
        let id=db.prepare("INSERT INTO live_sources (type,name,url,username,password,epg_url,content,use_vpn,public_streams) VALUES (?,?,?,?,?,?,?,?,?)")?
            .insert(params![kind,name,url,user,password,epg,content,vpn,public_streams])?;
        Ok(Json(source_json(&source_row(db,id)?)))
    }).await
}

async fn update_source(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    with_db(state,move|db,_|{
        let old=source_row(db,id)?;
        let url=if let Some(raw)=body.get("url"){normalize(raw,old["type"].as_str().unwrap_or("")).map_err(ApiError::bad)?}
            else{old["url"].as_str().unwrap_or("").to_owned()};
        let epg=if body["epgUrl"].is_string(){guide_url(&body["epgUrl"])?}else{old["epg_url"].as_str().map(str::to_owned)};
        let secret=|key:&str| if body[key].is_string(){string(&body[key],200)}else{old[key].as_str().map(str::to_owned)};
        let maximum=if let Some(value)=body.get("maxConn"){positive(value)}else{old["max_conn"].as_i64()};
        let vpn = body["vpn"].as_bool().unwrap_or(old["use_vpn"] == 1);
        let public = body["publicStreams"].as_bool().unwrap_or(old["public_streams"] == 1) && old["type"] == "m3u" && !vpn;
        db.execute("UPDATE live_sources SET name=?,url=?,enabled=?,username=?,password=?,epg_url=?,max_conn=?,use_vpn=?,public_streams=? WHERE id=?",
            params![trimmed(&body["name"],60).as_deref().or(old["name"].as_str()),url,
                body["enabled"].as_bool().unwrap_or(old["enabled"]!=0),secret("username"),secret("password"),epg,maximum,vpn,public,id])?;
        Ok(Json(source_json(&source_row(db,id)?)))
    }).await
}

async fn remove_source(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    library_only(p)?;
    with_db(state, move |db, _| {
        if db.execute("DELETE FROM live_sources WHERE id=?", [id])? == 0 {
            return Err(ApiError::missing());
        }
        Ok(ok())
    })
    .await
}

fn channel_json(row: &Value) -> Value {
    json!({"id":row["id"],"sourceId":row["source_id"],"number":row["number"],"name":row["name"],
        "logo":row["logo"],"group":row["grp"],"hidden":row["hidden"]!=0,
        "country":row["country"],"lang":row["lang"],"available":row["hidden"]!=2 && row["health_ok"]!=0})
}

async fn channels(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    with_db(state,|db,_|Ok(Json(json!(rows(db,"SELECT c.* FROM live_channels c JOIN live_sources s ON s.id=c.source_id WHERE s.enabled=1
        ORDER BY c.number,c.id",[])?.iter().map(channel_json).collect::<Vec<_>>())))).await
}

async fn update_channel(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    with_db(state,move|db,_|{
        let select="SELECT c.* FROM live_channels c JOIN live_sources s ON s.id=c.source_id WHERE c.id=? AND s.enabled=1";
        let current=rows(db,select,[id])?.pop().ok_or_else(ApiError::missing)?;
        let country = if body.get("country").is_some() { trimmed(&body["country"],16).map(|s| nerdflix_library_core::media_decisions::country_key(&s)) } else { current["country"].as_str().map(String::from) };
        let lang = if body.get("lang").is_some() { trimmed(&body["lang"],40).map(|s| nerdflix_library_core::media_decisions::language_key(&s)) } else { current["lang"].as_str().map(String::from) };
        let hidden = body["hidden"].as_bool().map(i64::from).or(current["hidden"].as_i64());
        let show = body["hidden"] == false;
        db.execute("UPDATE live_channels SET name=?,number=?,hidden=?,country=?,lang=?,
            health_ok=CASE WHEN ?6 THEN NULL ELSE health_ok END,
            health_at=CASE WHEN ?6 THEN NULL ELSE health_at END WHERE id=?7",
            params![trimmed(&body["name"],120).as_deref().or(current["name"].as_str()),positive(&body["number"]).or(current["number"].as_i64()),
                hidden,country,lang,show,id])?;
        Ok(Json(channel_json(&rows(db,select,[id])?.pop().ok_or_else(ApiError::missing)?)))
    }).await
}

async fn note_view(state: &Shared, profile: i64, channel: i64) {
    let _ = with_db(state.clone(), move |db, _| {
        db.execute("INSERT INTO live_recent(profile_id,channel_id,viewed_at) VALUES (?1,?2,?3)
            ON CONFLICT(profile_id,channel_id) DO UPDATE SET viewed_at=excluded.viewed_at",
            params![profile,channel,now_ms()])?;
        db.execute("DELETE FROM live_recent WHERE profile_id=?1 AND channel_id NOT IN (
            SELECT channel_id FROM live_recent WHERE profile_id=?1 ORDER BY viewed_at DESC,channel_id LIMIT 32
        )", [profile])?;
        Ok(())
    }).await;
}

#[derive(Default)]
struct HealthQueue {
    pending: VecDeque<i64>,
    running: bool,
}

pub(crate) struct HealthScans {
    permit: Arc<tokio::sync::Semaphore>,
    queue: Mutex<HealthQueue>,
}

impl Default for HealthScans {
    fn default() -> Self {
        Self {
            permit: Arc::new(tokio::sync::Semaphore::new(1)),
            queue: Mutex::default(),
        }
    }
}

impl HealthScans {
    fn try_start(&self) -> ApiResult<tokio::sync::OwnedSemaphorePermit> {
        self.permit
            .clone()
            .try_acquire_owned()
            .map_err(|_| ApiError::rate("A Live TV check is already running"))
    }
}

#[derive(Clone, Copy)]
enum ChannelHealth {
    Direct,
    Vpn,
    Dead,
}

async fn probe_stream(stream: &Stream, proxy: Option<&str>) -> bool {
    let mut headers = HeaderMap::new();
    headers.insert("range", HeaderValue::from_static("bytes=0-4095"));
    let trusted = stream.trusted.as_deref().filter(|_| proxy.is_none());
    tokio::time::timeout(Duration::from_secs(6), async {
        let Ok(mut response) = network::get_via(
            stream.url.clone(),
            headers,
            trusted,
            Duration::from_secs(5),
            proxy,
        )
        .await
        else {
            return false;
        };
        response.status().is_success()
            && response
                .chunk()
                .await
                .is_ok_and(|chunk| chunk.is_some_and(|bytes| !bytes.is_empty()))
    })
    .await
    .unwrap_or(false)
}

async fn channel_health(state: &Shared, row: &Value) -> Option<ChannelHealth> {
    let via_vpn = row["via_vpn"] == 1;
    let proxy = state.vpn.proxy();
    if via_vpn && proxy.is_none() {
        return None;
    }
    let Ok(stream) = stream_url(row) else {
        return Some(ChannelHealth::Dead);
    };
    if !via_vpn && probe_stream(&stream, None).await {
        return Some(ChannelHealth::Direct);
    }
    if (via_vpn || stream.plain)
        && let Some(proxy) = state.vpn.proxy()
        && probe_stream(&stream, Some(proxy)).await
    {
        return Some(ChannelHealth::Vpn);
    }
    if via_vpn && state.vpn.proxy().is_none() {
        return None;
    }
    Some(ChannelHealth::Dead)
}

async fn scan_health(
    state: Shared,
    ids: Vec<i64>,
    batch_size: usize,
) -> ApiResult<(usize, Vec<Value>)> {
    let mut checked = 0;
    let mut hidden = Vec::new();
    for batch in ids.chunks(batch_size) {
        let batch = batch.to_vec();
        let channels = with_db(state.clone(), move |db, _| {
            let placeholders = vec!["?"; batch.len()].join(",");
            Ok(rows(
                db,
                &format!(
                    "SELECT {STREAM_FIELDS}, {CHANNEL_USES_VPN} AS via_vpn
                 FROM live_channels c JOIN live_sources s ON s.id=c.source_id
                 WHERE c.id IN ({placeholders}) AND s.enabled=1 AND c.hidden IN (0, 2)"
                ),
                params_from_iter(batch),
            )?)
        })
        .await?;
        let mut probes = tokio::task::JoinSet::new();
        for row in channels {
            let state = state.clone();
            probes.spawn(async move {
                let health = channel_health(&state, &row).await?;
                Some((row, health))
            });
        }
        let mut results = Vec::new();
        while let Some(entry) = probes.join_next().await {
            if let Ok(Some(result)) = entry {
                results.push(result);
            }
        }
        checked += results.len();
        hidden.extend(with_db(state.clone(), move |db, _| {
            let tx = db.transaction()?;
            let mut names = Vec::new();
            for (row, health) in results {
                let dead = matches!(health, ChannelHealth::Dead);
                // Preserve VPN-only routing across failures and source-wide VPN changes.
                let discovered_vpn = matches!(health, ChannelHealth::Vpn) && row["via_vpn"] == 0;
                let changed = tx.execute(
                    "UPDATE live_channels SET hidden=?1, health_ok=?2, health_at=?3,
                         use_vpn=CASE WHEN ?4 THEN 1 ELSE use_vpn END
                     WHERE id=?5 AND source_id=?6 AND ref=?7 AND stream_url IS ?8
                       AND hidden=?9 AND use_vpn=?10 AND EXISTS(
                         SELECT 1 FROM live_sources s WHERE s.id=?6 AND s.enabled=1 AND s.use_vpn=?11
                           AND s.url=?12 AND s.username IS ?13 AND s.password IS ?14
                       )",
                    params![
                        if dead { 2 } else { 0 }, !dead, now_ms(), discovered_vpn,
                        row["id"].as_i64(), row["source_id"].as_i64(), row["ref"].as_str(),
                        row["stream_url"].as_str(), row["hidden"].as_i64(), row["channel_vpn"].as_i64(),
                        row["source_vpn"].as_i64(), row["url"].as_str(),
                        row["username"].as_str(), row["password"].as_str(),
                    ],
                )?;
                if changed != 0 && dead && row["hidden"] == 0 {
                    names.push(row["name"].clone());
                }
            }
            tx.commit()?;
            Ok(names)
        }).await?);
    }
    Ok((checked, hidden))
}

async fn health_channel_ids(state: Shared, source: Option<i64>) -> ApiResult<Vec<i64>> {
    let has_vpn = state.vpn.proxy().is_some();
    with_db(state, move |db, _| {
        let mut query = db.prepare(&format!(
            "SELECT c.id FROM live_channels c JOIN live_sources s ON s.id=c.source_id
             WHERE s.enabled=1 AND s.type='m3u' AND c.hidden IN (0, 2)
               AND (?1 IS NULL OR (s.id=?1 AND (c.health_at IS NULL OR c.health_at<s.refreshed_at)))
               AND (?2 OR NOT {CHANNEL_USES_VPN})
             ORDER BY coalesce(c.health_at, 0),c.id LIMIT 2000"
        ))?;
        Ok(query
            .query_map(params![source, has_vpn], |row| row.get(0))?
            .collect::<Result<Vec<i64>, _>>()?)
    })
    .await
}

async fn check_channels(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
) -> ApiResult {
    crate::account::admin_only(p)?;
    let permit = state.live_health.try_start()?;
    let ids = health_channel_ids(state.clone(), None).await?;
    tokio::spawn(async move {
        let _permit = permit;
        let _ = scan_health(state, ids, 8).await;
    });
    Ok(Json(json!({"started":true})))
}

async fn guide(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult {
    let start = tv::at(&query);
    let stop = start + tv::hours(&query) * 3_600_000.0;
    with_db(state,move|db,_|{
        let mut where_sql="FROM live_channels c JOIN live_sources s ON s.id=c.source_id WHERE s.enabled=1".to_owned();
        let mut args=Vec::<SqlValue>::new();
        let filter=|key:&str| query.get(key).filter(|value|!value.is_empty());
        let radio=filter("radio").map(String::as_str);
        if filter("unavailable").map(String::as_str) != Some("1") {
            where_sql.push_str(" AND c.hidden=0 AND coalesce(c.health_ok,1)<>0");
        } else {
            where_sql.push_str(" AND c.hidden IN (0, 2)");
        }
        if let Some(country) = filter("country") {
            where_sql.push_str(" AND c.country=?");
            args.push(SqlValue::Text(nerdflix_library_core::media_decisions::country_key(country)));
        }
        if let Some(language) = filter("lang") {
            let mine = language == "mine";
            let langs: Vec<String> = if mine { crate::profile_preferences::profile_languages(db, p.profile) }
                else { language.split(',').filter(|value| !value.is_empty() && *value != "*").take(20)
                    .map(nerdflix_library_core::media_decisions::language_key).collect() };
            if !langs.is_empty() || !mine && language.contains('*') {
                where_sql.push_str(" AND (");
                if mine || language.contains('*') {
                    where_sql.push_str("c.lang IS NULL");
                    if !langs.is_empty() { where_sql.push_str(" OR "); }
                }
                if !langs.is_empty() {
                    where_sql.push_str(&format!("c.lang IN ({})", vec!["?";langs.len()].join(",")));
                    args.extend(langs.into_iter().map(SqlValue::Text));
                }
                where_sql.push(')');
            }
        }
        // Channels with programme data in the window: "only" keeps just those, "first" sorts them ahead of the rest.
        let has_epg = format!("EXISTS(SELECT 1 FROM live_epg e WHERE e.source_id=c.source_id AND e.epg_id=c.epg_id AND e.stop>{} AND e.start<{})", start as i64, stop as i64);
        let guide_mode = filter("guide").map(String::as_str);
        if guide_mode == Some("only") {
            where_sql.push_str(&format!(" AND {has_epg}"));
        }
        if let Some(group)=filter("group").map(|value| value.trim()).filter(|group| !group.is_empty()) {
            where_sql.push_str(" AND live_category_matches(c.grp,?)");
            args.push(SqlValue::Text(group.to_owned()));
        }
        match radio{
            Some("only")=>where_sql.push_str(" AND live_is_radio(c.grp)"),
            Some("no")=>where_sql.push_str(" AND NOT live_is_radio(c.grp)"),
            _=>{}
        }
        if let Some(search)=filter("q"){
            where_sql.push_str(" AND instr(lower(c.name),lower(?))>0");
            args.push(SqlValue::Text(search.chars().take(60).collect()));
        }
        if let Some(ids)=filter("ids"){
            let ids:Vec<_>=ids.split(',').take(500).filter_map(|id|id.trim().parse::<i64>().ok()).collect();
            where_sql.push_str(&format!(" AND c.id IN ({})",vec!["?";ids.len()].join(",")));
            args.extend(ids.into_iter().map(SqlValue::Integer));
        }
        let total:i64=db.query_row(&format!("SELECT count(*) {where_sql}"),params_from_iter(&args),|row|row.get(0))?;
        let except_radio=match radio {
            Some("only")=>" AND live_is_radio(c.grp)",
            Some("no")=>" AND NOT live_is_radio(c.grp)",
            _=>"",
        };
        let groups:Vec<String>=db.prepare(&format!("SELECT DISTINCT c.grp FROM live_channels c JOIN live_sources s ON s.id=c.source_id
            WHERE s.enabled=1 AND c.hidden=0 AND c.grp IS NOT NULL {except_radio} ORDER BY c.grp"))?.query_map([],|row|row.get::<_,String>(0))?.collect::<Result<Vec<_>,_>>()?;
        let groups = split_groups(&groups);
        let limit=filter("limit").and_then(|n|n.parse::<i64>().ok()).filter(|n|*n!=0).unwrap_or(200).clamp(1,500);
        let offset=filter("offset").and_then(|n|n.parse::<i64>().ok()).unwrap_or(0).max(0);
        args.extend([SqlValue::Integer(limit),SqlValue::Integer(offset)]);
        let order = if guide_mode == Some("first") { format!("{has_epg} DESC,") } else { String::new() };
        let mut channels=rows(db,&format!("SELECT c.id,c.number,CASE WHEN s.type='hdhomerun' THEN c.ref ELSE cast(c.number AS TEXT) END label,
            c.name,c.logo,c.grp \"group\",c.country,c.lang,(c.hidden=0 AND coalesce(c.health_ok,1)<>0) available,
            CASE WHEN s.type='m3u' AND s.public_streams=1 AND NOT {CHANNEL_USES_VPN}
                AND c.hidden=0 AND coalesce(c.health_ok,1)<>0 THEN c.stream_url END candidate
            {where_sql} ORDER BY {order}c.number,c.id LIMIT ? OFFSET ?"),params_from_iter(args))?;
        let ids:Vec<_>=channels.iter().filter_map(|channel|channel["id"].as_i64()).collect();
        let mut by_id=HashMap::<i64,Vec<Value>>::new();
        if !ids.is_empty(){
            let mut args:Vec<_>=ids.into_iter().map(SqlValue::Integer).collect();
            let placeholders=vec!["?";args.len()].join(",");
            args.extend([SqlValue::Real(start),SqlValue::Real(stop)]);
            for slot in rows(db,&format!("SELECT c.id cid,e.start,e.stop,e.title,e.descr \"desc\" FROM live_channels c JOIN live_epg e
                ON e.source_id=c.source_id AND e.epg_id=c.epg_id WHERE c.id IN ({placeholders}) AND e.stop>? AND e.start<? ORDER BY e.start"),
                params_from_iter(args))? {
                let mut slot=slot;
                let id=slot.as_object_mut().and_then(|row|row.remove("cid")).and_then(|id|id.as_i64()).unwrap();
                by_id.entry(id).or_default().push(slot);
            }
        }
        for channel in &mut channels {
            channel["slots"]=json!(by_id.remove(&channel["id"].as_i64().unwrap()).unwrap_or_default());
            let candidate = channel.as_object_mut().and_then(|obj| obj.remove("candidate"));
            if let Some(url) = candidate.as_ref().and_then(Value::as_str).and_then(|s| network::http_url(s).ok())
                .filter(|url| network::host_is_public(url) && url.query().is_none() && url.fragment().is_none())
            {
                channel["publicUrl"] = json!(url.as_str());
            }
        }
        let facet = |column: &str| -> rusqlite::Result<Vec<String>> {
            db.prepare(&format!("SELECT DISTINCT c.{column} FROM live_channels c JOIN live_sources s ON s.id=c.source_id
                WHERE s.enabled=1 AND c.hidden=0 AND c.{column} IS NOT NULL ORDER BY c.{column}"))?
                .query_map([], |row| row.get(0))?.collect()
        };
        let recent: Vec<i64> = db.prepare("SELECT channel_id FROM live_recent WHERE profile_id=?1 ORDER BY viewed_at DESC,channel_id LIMIT 20")?
            .query_map([p.profile], |row| row.get(0))?.collect::<Result<_,_>>()?;
        Ok(Json(json!({"total":total,"groups":groups,"channels":channels,"countries":facet("country")?,"langs":facet("lang")?,"recent":recent})))
    }).await
}

#[derive(Default)]
struct Imported {
    reference: String,
    name: String,
    number: Option<i64>,
    logo: Option<String>,
    group: Option<String>,
    epg: Option<String>,
    stream: Option<String>,
    country: Option<String>,
    lang: Option<String>,
}

struct Programme {
    channel: String,
    start: i64,
    stop: i64,
    title: String,
    desc: String,
}

fn split_groups(groups: &[String]) -> Vec<String> {
    let set: std::collections::BTreeSet<&str> =
        groups.iter().flat_map(|group| categories(group)).collect();
    set.into_iter().map(str::to_owned).collect()
}

fn normalize_groups(group: &str) -> Option<String> {
    let mut seen = HashSet::new();
    let normalized = categories(group)
        .map(|category| {
            let end = category
                .char_indices()
                .nth(80)
                .map_or(category.len(), |(end, _)| end);
            category[..end].trim_end()
        })
        .filter(|category| seen.insert(*category))
        .take(32)
        .collect::<Vec<_>>()
        .join(";");
    (!normalized.is_empty()).then_some(normalized)
}

/// "CNN.us@East" or "CNN.us" -> "us".
fn id_country(id: &str) -> Option<&str> {
    let code = id.split('@').next()?.rsplit_once('.')?.1;
    (code.len() == 2 && code.bytes().all(|b| b.is_ascii_alphabetic())).then_some(code)
}

/// Loose key for matching a playlist channel to a guide channel: no accents, brackets, "HD"/"TV" or punctuation.
fn name_key(name: &str) -> String {
    let plain: String = name
        .to_lowercase()
        .chars()
        .map(|c| match c {
            'á' | 'à' | 'â' | 'ä' | 'ã' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' => 'i',
            'ó' | 'ò' | 'ô' | 'ö' | 'õ' => 'o',
            'ú' | 'ù' | 'û' | 'ü' => 'u',
            'ñ' => 'n',
            'ç' => 'c',
            c => c,
        })
        .collect();
    NAME_NOISE
        .replace_all(&plain, " ")
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

/// Guide channel id -> its display names.
fn xmltv_names(text: &str) -> HashMap<String, Vec<String>> {
    XMLTV_CHANNEL
        .find_iter(text)
        .filter(|m| m.len() < 20_000)
        .filter_map(|item| {
            let doc = roxmltree::Document::parse(item.as_str()).ok()?;
            let channel = doc.root_element();
            let names = channel
                .children()
                .filter(|n| n.has_tag_name("display-name"))
                .filter_map(|n| n.text())
                .map(str::to_owned)
                .collect();
            Some((channel.attribute("id")?.to_owned(), names))
        })
        .collect()
}

/// Playlists whose tvg-ids are not the guide's: adopt the guide's id when the channel names agree.
fn match_guide_names(
    db: &Connection,
    id: i64,
    guide: &HashMap<String, Vec<String>>,
) -> ApiResult<()> {
    if guide.is_empty() {
        return Ok(());
    }
    let mut by_name = HashMap::<_, Option<&String>>::new();
    for (guide_id, names) in guide {
        let base = guide_id
            .split_once('@')
            .map_or(guide_id.as_str(), |(base, _)| base);
        let stem = id_country(base)
            .and_then(|_| base.rsplit_once('.').map(|(stem, _)| stem))
            .unwrap_or(base)
            .replace('.', " ");
        for name in names.iter().map(String::as_str).chain([stem.as_str()]) {
            let key = name_key(name);
            if key.len() > 2 {
                by_name
                    .entry(key)
                    .and_modify(|candidate| {
                        if candidate.is_some_and(|previous| previous != guide_id) {
                            *candidate = None;
                        }
                    })
                    .or_insert(Some(guide_id));
            }
        }
    }
    let channels: Vec<(i64, String, Option<String>)> = db
        .prepare("SELECT id,name,epg_id FROM live_channels WHERE source_id=?")?
        .query_map([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<_, _>>()?;
    for (channel, name, current) in channels {
        if current.as_ref().is_some_and(|c| guide.contains_key(c)) {
            continue;
        }
        if let Some(Some(hit)) = by_name.get(&name_key(&name)) {
            db.execute(
                "UPDATE live_channels SET epg_id=? WHERE id=?",
                params![hit, channel],
            )?;
        }
    }
    Ok(())
}

/// iptv-org feed languages are ISO 639-3.
fn short_language(code: &str) -> &str {
    const CODES: &[(&str, &str)] = &[
        ("ara", "ar"),
        ("ben", "bn"),
        ("bul", "bg"),
        ("cat", "ca"),
        ("ces", "cs"),
        ("dan", "da"),
        ("deu", "de"),
        ("ell", "el"),
        ("eng", "en"),
        ("fas", "fa"),
        ("fin", "fi"),
        ("fra", "fr"),
        ("heb", "he"),
        ("hin", "hi"),
        ("hrv", "hr"),
        ("hun", "hu"),
        ("ind", "id"),
        ("ita", "it"),
        ("jpn", "ja"),
        ("kor", "ko"),
        ("nld", "nl"),
        ("nor", "no"),
        ("pol", "pl"),
        ("por", "pt"),
        ("ron", "ro"),
        ("rus", "ru"),
        ("slk", "sk"),
        ("spa", "es"),
        ("srp", "sr"),
        ("swe", "sv"),
        ("tam", "ta"),
        ("tha", "th"),
        ("tur", "tr"),
        ("ukr", "uk"),
        ("urd", "ur"),
        ("vie", "vi"),
        ("zho", "zh"),
        ("cmn", "zh"),
    ];
    CODES
        .iter()
        .find(|(long, _)| *long == code)
        .map_or(code, |(_, short)| *short)
}

/// Fills missing languages from the iptv-org feeds list. Best effort: nothing changes if it cannot be fetched.
async fn iptv_languages(channels: &mut [Imported], proxy: Option<&str>) {
    if !channels
        .iter()
        .any(|c| c.lang.is_none() && c.epg.as_deref().is_some_and(|id| id.contains('@')))
    {
        return;
    }
    let Ok(url) = network::http_url("https://iptv-org.github.io/api/feeds.json") else {
        return;
    };
    let Ok(bytes) = provider(url, None, 30, 30_000_000, true, proxy).await else {
        return;
    };
    let Ok(feeds) = serde_json::from_slice::<Vec<Value>>(&bytes) else {
        return;
    };
    let mut languages = HashMap::new();
    for feed in &feeds {
        if let (Some(channel), Some(lang)) =
            (feed["channel"].as_str(), feed["languages"][0].as_str())
            && (feed["is_main"] == true || !languages.contains_key(channel))
        {
            languages.insert(channel, lang);
        }
    }
    for c in channels {
        let found = c
            .epg
            .as_deref()
            .and_then(|id| languages.get(id.split('@').next()?));
        if c.lang.is_none()
            && let Some(lang) = found
        {
            c.lang = Some(nerdflix_library_core::media_decisions::language_key(
                short_language(lang),
            ));
        }
    }
}

fn m3u(text: &str) -> (Vec<Imported>, Option<String>) {
    let attributes = |line: &str| {
        M3U_FIELD
            .captures_iter(line)
            .map(|m| (m[1].to_ascii_lowercase(), m[2].to_owned()))
            .collect::<HashMap<_, _>>()
    };
    let mut channels = Vec::new();
    let mut seen = HashSet::new();
    let mut info = None;
    let mut epg = None;
    let mut group = None;
    for line in text
        .trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        if line.starts_with("#EXTM3U") {
            let attributes = attributes(line);
            epg = attributes
                .get("x-tvg-url")
                .or_else(|| attributes.get("url-tvg"))
                .and_then(|url| url.split(',').next())
                .map(str::trim)
                .filter(|url| network::http_url(url).is_ok())
                .map(str::to_owned);
        } else if line.starts_with("#EXTINF") {
            let after = line.rfind('"').map_or(0, |idx| idx + 1);
            let name = line[after..]
                .split_once(',')
                .map_or("", |(_, name)| name.trim())
                .to_owned();
            info = Some((name, attributes(line)));
        } else if let Some(value) = line.strip_prefix("#EXTGRP:") {
            group = Some(value.trim().to_owned());
        } else if !line.starts_with('#')
            && let Some((name, attr)) = info
                .take()
                .filter(|_| line.len() < 1000 && network::http_url(line).is_ok())
        {
            let name = if name.is_empty() {
                attr.get("tvg-name").map_or("", String::as_str)
            } else {
                &name
            };
            let epg = attr
                .get("tvg-id")
                .filter(|value| !value.is_empty())
                .cloned();
            let reference = hex::encode(Sha1::digest(format!(
                "{}|{line}",
                epg.as_deref().unwrap_or("")
            )))[..12]
                .to_owned();
            let grp = attr
                .get("group-title")
                .filter(|value| categories(value).next().is_some())
                .or(group.as_ref());
            let skipped = grp.is_some_and(|group| {
                categories(group).any(|category| {
                    matches!(
                        category.to_ascii_lowercase().as_str(),
                        "religious" | "religion" | "shop" | "shopping"
                    )
                })
            });
            if !name.is_empty() && !skipped && seen.insert(reference.clone()) {
                channels.push(Imported {
                    reference,
                    name: name.chars().take(120).collect(),
                    number: attr
                        .get("tvg-chno")
                        .and_then(|value| value.parse::<f64>().ok())
                        .filter(|n| n.is_finite() && *n > 0.0)
                        .map(|n| n as i64),
                    logo: attr
                        .get("tvg-logo")
                        .filter(|value| network::http_url(value).is_ok())
                        .cloned(),
                    group: grp.and_then(|group| normalize_groups(group)),
                    country: attr
                        .get("tvg-country")
                        .or_else(|| attr.get("country"))
                        .filter(|s| !s.is_empty())
                        .map(String::as_str)
                        .or_else(|| id_country(epg.as_deref()?))
                        .map(nerdflix_library_core::media_decisions::country_key),
                    epg,
                    stream: Some(line.into()),
                    lang: attr
                        .get("tvg-language")
                        .or_else(|| attr.get("language"))
                        .filter(|s| !s.is_empty())
                        .map(|value| nerdflix_library_core::media_decisions::language_key(value)),
                });
            }
        }
    }
    (channels, epg)
}

fn xmltv_time(input: &str) -> Option<i64> {
    let m = XMLTV_TIME.captures(input.trim())?;
    let date = if m[1].len() == 12 {
        format!("{}00", &m[1])
    } else {
        m[1].to_owned()
    };
    let zone = m.get(2).map_or("+0000", |zone| zone.as_str());
    chrono::DateTime::parse_from_str(&format!("{date} {zone}"), "%Y%m%d%H%M%S %z")
        .ok()
        .map(|date| date.timestamp_millis())
}

type Guide = (Vec<Programme>, HashMap<String, Vec<String>>);

fn xmltv(bytes: Vec<u8>) -> Result<Guide, String> {
    let bytes = if bytes.starts_with(&[0x1f, 0x8b]) {
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(bytes.as_slice())
            .take(600_000_001)
            .read_to_end(&mut out)
            .map_err(|_| "could not decompress the guide")?;
        if out.len() > 600_000_000 {
            return Err("guide is too large".into());
        }
        out
    } else {
        bytes
    };
    let text = String::from_utf8_lossy(&bytes);
    let now = now_ms();
    let result = XMLTV_ITEM
        .find_iter(&text)
        .filter(|m| m.len() < 200_000)
        .filter_map(|item| {
            let doc = roxmltree::Document::parse(item.as_str()).ok()?;
            let programme = doc.root_element();
            let start = xmltv_time(programme.attribute("start")?)?;
            let stop = xmltv_time(programme.attribute("stop")?)?;
            if stop <= start || stop <= now - 3 * 3_600_000 || start >= now + 48 * 3_600_000 {
                return None;
            }
            let child = |name| {
                programme
                    .children()
                    .find(|node| node.has_tag_name(name))
                    .and_then(|node| node.text())
                    .map(str::trim)
                    .unwrap_or("")
            };
            let channel = programme.attribute("channel")?;
            let title = child("title");
            if channel.is_empty() || title.is_empty() {
                return None;
            }
            Some(Programme {
                channel: channel.into(),
                start,
                stop,
                title: title.chars().take(200).collect(),
                desc: child("desc").chars().take(600).collect(),
            })
        })
        .collect();
    Ok((result, xmltv_names(&text)))
}

fn replace_channels(
    db: &mut Connection,
    id: i64,
    list: Vec<Imported>,
    maximum: Option<i64>,
) -> ApiResult<i64> {
    let tx = db.transaction()?;
    let mut obsolete: HashSet<String> = tx
        .prepare("SELECT ref FROM live_channels WHERE source_id=?")?
        .query_map([id], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    for (i, channel) in list.into_iter().enumerate() {
        obsolete.remove(&channel.reference);
        let number = channel.number.unwrap_or(i as i64 + 1);
        tx.execute("INSERT INTO live_channels (source_id,number,name,logo,grp,ref,epg_id,stream_url,country,lang) VALUES (?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(source_id,ref) DO UPDATE SET number=excluded.number,name=excluded.name,
            logo=excluded.logo,grp=excluded.grp,epg_id=excluded.epg_id,stream_url=excluded.stream_url,
            country=coalesce(excluded.country,country),lang=coalesce(excluded.lang,lang)",
            params![id,number,channel.name,channel.logo,channel.group,channel.reference,channel.epg,channel.stream,channel.country,channel.lang])?;
    }
    for reference in obsolete {
        tx.execute(
            "DELETE FROM live_channels WHERE source_id=?1 AND ref=?2",
            params![id, reference],
        )?;
    }
    tx.execute(
        "UPDATE live_sources SET refreshed_at=?,max_conn=coalesce(?,max_conn) WHERE id=?",
        params![now_ms(), maximum, id],
    )?;
    let count = tx.query_row(
        "SELECT count(*) FROM live_channels WHERE source_id=?",
        [id],
        |row| row.get(0),
    )?;
    tx.commit()?;
    Ok(count)
}

fn replace_epg(db: &mut Connection, id: i64, list: Vec<Programme>) -> ApiResult<i64> {
    let tx = db.transaction()?;
    tx.execute("DELETE FROM live_epg WHERE source_id=?", [id])?;
    let mut count = 0;
    for p in list {
        count+=tx.execute("INSERT OR IGNORE INTO live_epg (source_id,epg_id,start,stop,title,descr) SELECT ?1,?2,?3,?4,?5,?6
            WHERE EXISTS(SELECT 1 FROM live_channels WHERE source_id=?1 AND epg_id=?2)",
            params![id,p.channel,p.start,p.stop,p.title,p.desc])? as i64;
    }
    tx.commit()?;
    Ok(count)
}

async fn provider(
    url: Url,
    trusted: Option<&str>,
    seconds: u64,
    limit: usize,
    follow: bool,
    proxy: Option<&str>,
) -> Result<Vec<u8>, String> {
    let timeout = Duration::from_secs(seconds);
    let response = if follow {
        network::get_via(url, HeaderMap::new(), trusted, timeout, proxy).await?
    } else {
        network::client_via(&url, trusted, timeout, proxy)
            .await?
            .get(url)
            .send()
            .await
            .map_err(|_| "request failed")?
    };
    if !response.status().is_success() {
        return Err(format!("provider answered {}", response.status().as_u16()));
    }
    Ok(network::read(response, limit).await?)
}

async fn read_json(
    url: Url,
    trusted: Option<&str>,
    seconds: u64,
    limit: usize,
    proxy: Option<&str>,
) -> Result<Value, String> {
    let bytes = provider(url, trusted, seconds, limit, false, proxy).await?;
    serde_json::from_slice(&bytes).map_err(|_| "invalid provider response".into())
}

fn feed_url(base: &str, path: &str) -> Result<Url, String> {
    Ok(network::http_url(&format!("{base}/{path}"))?)
}

fn xtream(base: &str, path: &str, src: &Value, action: Option<&str>) -> Result<Url, String> {
    let mut url = feed_url(base, path)?;
    url.query_pairs_mut()
        .append_pair("username", src["username"].as_str().unwrap_or(""))
        .append_pair("password", src["password"].as_str().unwrap_or(""));
    if let Some(action) = action {
        url.query_pairs_mut().append_pair("action", action);
    }
    Ok(url)
}

fn xtream_channels(streams: &Value, categories: &Value) -> Vec<Imported> {
    let groups: HashMap<_, _> = categories
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let name = &row["category_name"];
            Some((
                scalar(&row["category_id"], 20)?,
                name.as_str()
                    .and_then(normalize_groups)
                    .or_else(|| name.as_number().map(ToString::to_string))?,
            ))
        })
        .collect();
    streams
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let reference = scalar(&row["stream_id"], 12)
                .filter(|s| s.bytes().all(|byte| byte.is_ascii_digit()))?;
            let name = trimmed(&row["name"], 120)?;
            Some(Imported {
                reference,
                name,
                number: positive(&row["num"]),
                logo: scalar(&row["stream_icon"], 500)
                    .filter(|logo| network::http_url(logo).is_ok()),
                group: scalar(&row["category_id"], 20).and_then(|key| groups.get(&key).cloned()),
                epg: scalar(&row["epg_channel_id"], 120),
                stream: None,
                ..Imported::default()
            })
        })
        .collect()
}

fn hdhr_lineup(value: &Value) -> Vec<Imported> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let reference = string(&row["GuideNumber"], 12).filter(|s| HDHR_REF.is_match(s))?;
            if row["DRM"] == true || row["DRM"].as_i64().is_some_and(|v| v != 0) {
                return None;
            }
            let number = reference.split('.').next()?.parse().ok();
            let mut name =
                string(&row["GuideName"], 120).unwrap_or_else(|| format!("Channel {reference}"));
            if row["HD"] == true || row["HD"].as_i64().is_some_and(|v| v != 0) {
                name.push_str(" HD");
            }
            Some(Imported {
                reference: reference.clone(),
                name,
                number,
                epg: Some(reference),
                ..Imported::default()
            })
        })
        .collect()
}

async fn lineup(
    src: &Value,
    proxy: Option<&str>,
) -> Result<(Vec<Imported>, Option<i64>, Option<String>, Option<String>), String> {
    let base = src["url"].as_str().unwrap_or("");
    let kind = src["type"].as_str().unwrap_or("");
    let host = Url::parse(base)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned));
    let trusted = host.as_deref();
    let configured = src["epg_url"].as_str().map(str::to_owned);
    match kind {
        "hdhomerun" => {
            let channels = hdhr_lineup(
                &read_json(
                    feed_url(base, "lineup.json")?,
                    trusted,
                    8,
                    20_000_000,
                    proxy,
                )
                .await?,
            );
            if channels.is_empty() {
                return Err(
                    "the device reports no channels (scan for channels in its setup page)".into(),
                );
            }
            let info = read_json(
                feed_url(base, "discover.json")?,
                trusted,
                8,
                2_000_000,
                proxy,
            )
            .await
            .ok();
            let tuners = info
                .as_ref()
                .map(|info| positive(&info["TunerCount"]).unwrap_or(2));
            let token = info.as_ref().and_then(|v| string(&v["DeviceAuth"], 200));
            Ok((channels, tuners, configured, token))
        }
        "xtream" => {
            let url = xtream(base, "player_api.php", src, None)?;
            let info = read_json(url, trusted, 8, 2_000_000, proxy).await?;
            let account = &info["user_info"];
            if !account.is_object() {
                return Err("not an Xtream server".into());
            }
            if positive(&account["auth"]) != Some(1) {
                return Err("login refused (check username and password)".into());
            }
            if account["status"]
                .as_str()
                .is_some_and(|s| !s.eq_ignore_ascii_case("active"))
            {
                return Err("account is inactive".into());
            }
            let max = positive(&account["max_connections"]).unwrap_or(1);
            let (categories, streams) = tokio::try_join!(
                read_json(
                    xtream(base, "player_api.php", src, Some("get_live_categories"))?,
                    trusted,
                    15,
                    20_000_000,
                    proxy,
                ),
                read_json(
                    xtream(base, "player_api.php", src, Some("get_live_streams"))?,
                    trusted,
                    30,
                    80_000_000,
                    proxy,
                ),
            )?;
            let channels = xtream_channels(&streams, &categories);
            if channels.is_empty() {
                return Err("the account has no live channels".into());
            }
            Ok((
                channels,
                Some(max),
                configured.or(Some(xtream(base, "xmltv.php", src, None)?.into())),
                None,
            ))
        }
        _ => {
            let content = if let Some(body) = src["content"].as_str() {
                body.to_owned()
            } else {
                String::from_utf8_lossy(
                    &provider(
                        network::http_url(base)?,
                        trusted,
                        30,
                        60_000_000,
                        true,
                        proxy,
                    )
                    .await?,
                )
                .into_owned()
            };
            let (channels, epg) = tokio::task::spawn_blocking(move || m3u(&content))
                .await
                .map_err(|_| "could not read the list")?;
            if channels.is_empty() {
                return Err("no http(s) channels found in the list".into());
            }
            let listed = if let Some(raw) = epg {
                if let Ok(url) = network::http_url(&raw) {
                    network::client_via(&url, trusted, Duration::from_secs(5), proxy)
                        .await
                        .is_ok()
                        .then_some(raw)
                } else {
                    None
                }
            } else {
                None
            };
            Ok((channels, None, configured.or(listed), None))
        }
    }
}

async fn hdhr_guide(token: &str, proxy: Option<&str>) -> Result<Vec<Programme>, String> {
    let env = std::env::var("HDHR_GUIDE_URL").ok();
    let base = network::http_url(
        env.as_deref()
            .unwrap_or("https://api.hdhomerun.com/api/guide.php"),
    )?;
    let trusted = env.as_ref().and_then(|_| base.host_str());
    let now = now_ms();
    let until = now + 48 * 3_600_000;
    let mut from = 0;
    let mut programs = Vec::new();
    for _ in 0..24 {
        let mut url = base.clone();
        url.query_pairs_mut().append_pair("DeviceAuth", token);
        if from > 0 {
            url.query_pairs_mut()
                .append_pair("Start", &(from / 1000).to_string());
        }
        let page = read_json(url, trusted, 20, 40_000_000, proxy).await?;
        let mut ends = Vec::new();
        for row in page.as_array().into_iter().flatten() {
            let Some(channel) = string(&row["GuideNumber"], 12) else {
                continue;
            };
            let mut last = 0;
            for entry in row["Guide"].as_array().into_iter().flatten() {
                let (Some(start), Some(stop), Some(title)) = (
                    positive(&entry["StartTime"]),
                    positive(&entry["EndTime"]),
                    string(&entry["Title"], 200),
                ) else {
                    continue;
                };
                let (start, stop) = (start.saturating_mul(1000), stop.saturating_mul(1000));
                if stop <= start {
                    continue;
                }
                last = last.max(stop);
                if stop > now - 3 * 3_600_000 && start < until {
                    let desc = [
                        string(&entry["EpisodeTitle"], 200),
                        string(&entry["Synopsis"], 1000),
                    ]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
                    .join(". ");
                    programs.push(Programme {
                        channel: channel.clone(),
                        start,
                        stop,
                        title,
                        desc,
                    });
                }
            }
            if last > 0 {
                ends.push(last);
            }
        }
        let far = ends.iter().copied().max().unwrap_or(0);
        let last = ends.into_iter().min().unwrap_or(0);
        if far <= from || last >= until {
            break;
        }
        from = if last > from { last } else { far };
    }
    if programs.is_empty() {
        Err("the guide service returned nothing for this device".into())
    } else {
        Ok(programs)
    }
}

async fn refresh(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    library_only(p)?;
    refresh_source(state, id).await
}

pub async fn refresh_source(state: Shared, id: i64) -> ApiResult {
    let src = with_db(state.clone(), move |db, _| source_row(db, id)).await?;
    let proxy = if src["use_vpn"] == 1 {
        Some(
            state
                .vpn
                .proxy()
                .ok_or_else(|| ApiError::upstream("The VPN for this source is unavailable"))?,
        )
    } else {
        None
    };
    let (lineup, max, epg, hdhr) = lineup(&src, proxy)
        .await
        .map_err(|error| ApiError::upstream(format!("could not read the provider: {error}")))?;
    let mut lineup = lineup;
    iptv_languages(&mut lineup, proxy).await;
    let channels = with_db(state.clone(), move |db, _| {
        replace_channels(db, id, lineup, max)
    })
    .await?;
    if src["type"] == "m3u" && src["enabled"] == 1 {
        scan_source(state.clone(), id);
    }
    let mut result = json!({"channels":channels});
    let guide = if let Some(epg) = epg {
        let configured = src["epg_url"].as_str() == Some(&epg);
        let url = network::http_url(&epg).map_err(ApiError::upstream)?;
        let source = src["url"].as_str().and_then(|base| Url::parse(base).ok());
        let trusted = if configured {
            url.host_str()
        } else {
            source.as_ref().and_then(Url::host_str)
        };
        match provider(url.clone(), trusted, 60, 150_000_000, false, proxy).await {
            Ok(bytes) => Some(
                tokio::task::spawn_blocking(move || xmltv(bytes))
                    .await
                    .map_err(ApiError::internal)?,
            ),
            Err(error) => Some(Err(error)),
        }
    } else if src["type"] == "hdhomerun" {
        Some(if let Some(token) = hdhr {
            hdhr_guide(&token, proxy)
                .await
                .map(|programs| (programs, HashMap::new()))
        } else {
            Err("the device did not give a guide key".into())
        })
    } else {
        None
    };
    match guide {
        Some(Ok((programs, names))) => {
            result["guide"] = json!(
                with_db(state.clone(), move |db, _| {
                    match_guide_names(db, id, &names)?;
                    replace_epg(db, id, programs)
                })
                .await?
            )
        }
        Some(Err(error)) => result["guideError"] = json!(error),
        None => {}
    }
    Ok(Json(result))
}

/// Coalesce refreshes for queued sources and process one bounded scan at a time.
fn scan_source(state: Shared, id: i64) {
    {
        let mut queue = state.live_health.queue.lock().unwrap();
        if !queue.pending.contains(&id) {
            queue.pending.push_back(id);
        }
        if queue.running {
            return;
        }
        queue.running = true;
    }
    tokio::spawn(async move {
        loop {
            let Ok(_permit) = state.live_health.permit.acquire().await else {
                return;
            };
            let id = {
                let mut queue = state.live_health.queue.lock().unwrap();
                let Some(id) = queue.pending.pop_front() else {
                    queue.running = false;
                    return;
                };
                id
            };
            if let Ok(ids) = health_channel_ids(state.clone(), Some(id)).await {
                let _ = scan_health(state.clone(), ids, 8).await;
            }
        }
    });
}

pub fn start_refresh(state: &Shared) -> tokio::task::JoinHandle<()> {
    let state = Arc::downgrade(state);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(3600)).await;
            let Some(state) = state.upgrade() else {
                break;
            };
            let stale = now_ms() - 12 * 3_600_000;
            let sources = with_db(state.clone(), move |db, _| {
                let mut query = db.prepare(
                    "SELECT id FROM live_sources WHERE enabled=1 AND coalesce(refreshed_at,0)<? ORDER BY id",
                )?;
                Ok(query.query_map([stale], |row| row.get(0))?.collect::<Result<Vec<i64>, _>>()?)
            }).await;
            for id in sources.unwrap_or_default() {
                let _ = refresh_source(state.clone(), id).await;
            }
        }
    })
}

#[cfg(test)]
mod parity_tests {
    use super::*;

    #[test]
    fn playlist_rules_match_the_old_server() {
        let list = "#EXTM3U\n#EXTINF:-1 tvg-id=\"A.mx@SD\" group-title=\" News; Public ;;News\",A\nhttp://x/a\n#EXTINF:-1 group-title=\"News; Religious\",B\nhttp://x/b\n";
        let (channels, _) = m3u(list);
        assert_eq!(channels.len(), 1);
        assert_eq!(channels[0].country.as_deref(), Some("MX"));
        assert_eq!(channels[0].group.as_deref(), Some("News;Public"));
        assert_eq!(
            split_groups(&["News;\u{a0}Public ".into(), "News".into()]),
            ["News", "Public"]
        );
        assert_eq!(name_key("Canal Once HD (720p)"), name_key("Once TV"));
        assert_eq!(
            xmltv_names(
                "<tv><channel id=\"once.mx\"><display-name>Once</display-name></channel></tv>"
            )["once.mx"],
            ["Once"]
        );
    }

    #[test]
    fn existing_group_values_match_whole_trimmed_categories() {
        let db = crate::db::open(std::path::Path::new(":memory:")).unwrap();
        let matches: (bool, bool, bool, bool) = db
            .query_row(
                "SELECT live_category_matches(?1, 'News'), live_category_matches(?1, 'Public'),
                live_category_matches(?1, 'Pub'), live_is_radio(?1)",
                [" News ;\u{a0}Public ;\tRadio Local"],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(matches, (true, true, false, true));
    }

    #[test]
    fn guide_names_handle_feed_suffixes_and_ambiguous_aliases() {
        let db = crate::db::open(std::path::Path::new(":memory:")).unwrap();
        db.execute_batch(
            "INSERT INTO live_sources (id,type,name,url) VALUES (1,'m3u','Test','upload://pasted');
            INSERT INTO live_channels (id,source_id,number,name,ref) VALUES
                (1,1,1,'Azteca','a'), (2,1,2,'Regional','b');",
        )
        .unwrap();
        let guide = HashMap::from([
            ("Azteca.mx@Ñá".into(), Vec::new()),
            ("regional-east.mx".into(), vec!["Regional".into()]),
            ("regional-west.mx".into(), vec!["Regional".into()]),
        ]);
        match_guide_names(&db, 1, &guide).unwrap();
        let ids: Vec<Option<String>> = db
            .prepare("SELECT epg_id FROM live_channels ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(ids, [Some("Azteca.mx@Ñá".into()), None]);
    }

    #[tokio::test]
    async fn revoking_a_device_ends_its_open_live_stream() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let tuner = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = tuner.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = tuner.accept().await.unwrap();
            let _ = socket.read(&mut [0; 4096]).await;
            let _ = socket
                .write_all(b"HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n")
                .await;
            let mut packets = vec![0xff; 188 * 4];
            packets
                .iter_mut()
                .step_by(188)
                .for_each(|byte| *byte = 0x47);
            while socket.write_all(&packets).await.is_ok() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        });
        let work = tempfile::tempdir().unwrap();
        let mut state = crate::tests::app_state(&work);
        std::sync::Arc::get_mut(&mut state).unwrap().capabilities =
            crate::HostCapabilities::local_only();
        let viewer = crate::tests::paired_device(&state, "tv");
        state
            .db
            .lock()
            .unwrap()
            .execute_batch(&format!(
                "INSERT INTO live_sources (id,type,name,url) VALUES (1,'m3u','T','http://{address}/list');
                 INSERT INTO live_channels (id,source_id,number,name,ref,stream_url)
                 VALUES (1,1,1,'One','1','http://{address}/one.ts');"
            ))
            .unwrap();
        let exp = crate::auth::now_ms() / 1000 + 60;
        let sig = state.auth.sign_live_transport(viewer, 1, exp);
        let ticket = Query(TransportTicket { exp, sig });
        let response = transport_stream(State(state.clone()), Path(1), ticket, None, Method::GET)
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let mut body = Box::pin(axum::body::to_bytes(response.into_body(), usize::MAX));
        // Still paired after the first check, so the stream goes on.
        let playing = tokio::time::timeout(Duration::from_secs(7), &mut body).await;
        assert!(playing.is_err());
        state
            .db
            .lock()
            .unwrap()
            .execute("DELETE FROM devices", [])
            .unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(10), &mut body).await;
        assert!(ended.expect("the stream must end").is_ok());
    }

    #[tokio::test]
    async fn refresh_scans_queue_distinct_sources_behind_an_active_check() {
        let work = tempfile::TempDir::new().unwrap();
        let state = crate::tests::app_state(&work);
        with_db(state.clone(), |db, _| {
            db.execute_batch("INSERT INTO live_sources (id,type,name,url,use_vpn,refreshed_at) VALUES
                (1,'m3u','First','upload://pasted',0,1), (2,'m3u','Second','upload://pasted',0,1),
                (3,'m3u','VPN','upload://pasted',1,1);
                INSERT INTO live_channels (id,source_id,number,name,ref,stream_url) VALUES
                (1,1,1,'First','a','bad url'), (2,2,2,'Second','b','bad url'), (3,3,3,'VPN','c','bad url');")?;
            Ok(())
        }).await.unwrap();

        let permit = state.live_health.try_start().unwrap();
        for id in [1, 2, 2, 3] {
            scan_source(state.clone(), id);
        }
        assert_eq!(state.live_health.queue.lock().unwrap().pending, [1, 2, 3]);
        drop(permit);

        tokio::time::timeout(Duration::from_secs(5), async {
            while state.live_health.queue.lock().unwrap().running {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let checked = with_db(state, |db, _| {
            Ok(db
                .prepare("SELECT id FROM live_channels WHERE health_at IS NOT NULL ORDER BY id")?
                .query_map([], |row| row.get::<_, i64>(0))?
                .collect::<Result<Vec<_>, _>>()?)
        })
        .await
        .unwrap();
        assert_eq!(checked, [1, 2]);
    }
}

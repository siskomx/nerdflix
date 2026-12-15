//! Protocol validation and request construction. The host owns discovery sockets,
//! temporary receiver handles and signed playback URLs.
use serde_json::Value;
use std::net::Ipv4Addr;
use url::{Host, Url};

pub const RENDERER: &str = "urn:schemas-upnp-org:device:MediaRenderer:1";
pub const TRANSPORT: &str = "urn:schemas-upnp-org:service:AVTransport:";

pub fn discovery(group: std::net::SocketAddrV4) -> String {
    format!("M-SEARCH * HTTP/1.1\r\nHOST: {group}\r\nMAN: \"ssdp:discover\"\r\nMX: 1\r\nST: {RENDERER}\r\n\r\n")
}

/// A description and every endpoint it references must stay on the responding
/// device. Never resolve names, forward credentials, or follow redirects.
pub fn same_receiver(url: &Url, ip: Ipv4Addr) -> bool {
    ip.is_private()
        && url.scheme() == "http"
        && url.host() == Some(Host::Ipv4(ip))
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.port() != Some(0)
}

pub fn location(reply: &[u8], sender: Ipv4Addr) -> Option<Url> {
    let mut lines = std::str::from_utf8(reply).ok()?.lines();
    let status = lines.next()?;
    if !status.starts_with("HTTP/1.") || status.split_whitespace().nth(1)? != "200" {
        return None;
    }
    let mut location = None;
    let mut renderer = false;
    for line in lines.take_while(|s| !s.trim().is_empty()) {
        let Some((key, val)) = line.split_once(':') else {
            continue;
        };
        if key.eq_ignore_ascii_case("location") {
            location = Url::parse(val.trim()).ok();
        }
        if key.eq_ignore_ascii_case("st") {
            renderer = val.trim().eq_ignore_ascii_case(RENDERER);
        }
    }
    location.filter(|url| renderer && same_receiver(url, sender))
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Action {
    Play { id: i64, start: f64 },
    Pause,
    Resume,
    Stop,
    Seek(f64),
}

pub fn action(body: &Value) -> Option<Action> {
    let seconds = |v: &Value| v.as_f64().filter(|s| (0.0..=31_536_000.0).contains(s));
    let media = &body["media"];
    Some(match body["action"].as_str()? {
        "play" if media["kind"] == "media" => Action::Play {
            id: media["id"]
                .as_i64()
                .filter(|id| (1..=i32::MAX as i64).contains(id))?,
            start: if media["start"].is_null() {
                0.0
            } else {
                seconds(&media["start"])?
            },
        },
        "pause" => Action::Pause,
        "resume" => Action::Resume,
        "stop" => Action::Stop,
        "seek" => Action::Seek(seconds(&body["value"])?),
        _ => return None,
    })
}

#[derive(Clone, Debug)]
pub struct Stream {
    pub url: String,
    pub start: f64,
    pub duration: f64,
    pub hls: bool,
}

fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

pub fn set_uri(stream: &Stream, metadata: bool) -> String {
    let url = escape(&stream.url);
    let meta = if metadata {
        let mime = if stream.hls {
            "application/vnd.apple.mpegurl"
        } else {
            "video/mp4"
        };
        escape(&format!(
            r#"<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"><item id="1" parentID="0" restricted="1"><dc:title>Nerdflix</dc:title><upnp:class>object.item.videoItem</upnp:class><res protocolInfo="http-get:*:{mime}:*">{url}</res></item></DIDL-Lite>"#
        ))
    } else {
        String::new()
    };
    format!("<CurrentURI>{url}</CurrentURI><CurrentURIMetaData>{meta}</CurrentURIMetaData>")
}

pub fn soap(service: &str, method: &str, arguments: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:{method} xmlns:u="{service}"><InstanceID>0</InstanceID>{arguments}</u:{method}></s:Body></s:Envelope>"#
    )
}

pub fn transport(action: Action) -> (&'static str, String) {
    match action {
        Action::Play { .. } | Action::Resume => ("Play", "<Speed>1</Speed>".into()),
        Action::Pause => ("Pause", String::new()),
        Action::Stop => ("Stop", String::new()),
        Action::Seek(time) => {
            let s = time as u64;
            (
                "Seek",
                format!(
                    "<Unit>REL_TIME</Unit><Target>{:02}:{:02}:{:02}</Target>",
                    s / 3600,
                    s / 60 % 60,
                    s % 60
                ),
            )
        }
    }
}

/// Classic HTTP video receivers take a fraction on /play and seconds on /scrub.
pub fn airplay(action: Action, stream: Option<&Stream>) -> Option<(String, String)> {
    let path = match action {
        Action::Play { .. } => {
            let s = stream?;
            let fraction = if s.duration > 0.0 {
                (s.start / s.duration).clamp(0.0, 1.0)
            } else {
                0.0
            };
            return Some((
                "/play".into(),
                format!(
                    "Content-Location: {}\r\nStart-Position: {fraction:.6}\r\n",
                    s.url
                ),
            ));
        }
        Action::Resume => "/rate?value=1.0".into(),
        Action::Pause => "/rate?value=0.0".into(),
        Action::Stop => "/stop".into(),
        Action::Seek(at) => format!("/scrub?position={at:.3}"),
    };
    Some((path, String::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn renderer_cannot_redirect_the_host() {
        let ip = Ipv4Addr::new(10, 0, 0, 42);
        let reply = |host: &str| {
            format!("HTTP/1.1 200 OK\r\nst: {RENDERER}\r\nLOCATION: http://{host}/description.xml\r\n\r\n")
        };
        assert!(location(reply(&ip.to_string()).as_bytes(), ip).is_some());
        for host in ["localhost", "other.invalid", "[::1]", "user@localhost"] {
            assert!(location(reply(host).as_bytes(), ip).is_none());
        }
    }

    #[test]
    fn timeline_and_escaped_urls() {
        let s = Stream {
            url: "https://example.org/movie?exp=2&sig=opaque".into(),
            start: 25.0,
            duration: 100.0,
            hls: false,
        };
        let args = set_uri(&s, true);
        assert!(args.contains("2&amp;sig=opaque</CurrentURI>"));
        assert!(args.contains("2&amp;amp;sig=opaque"));
        assert!(transport(Action::Seek(3723.0)).1.contains("01:02:03"));
        assert!(airplay(Action::Play { id: 1, start: 25.0 }, Some(&s))
            .unwrap()
            .1
            .contains("0.250000"));
        assert!(
            action(&serde_json::json!({"action":"play","media":{"kind":"media","id":-1}}))
                .is_none()
        );
    }
}

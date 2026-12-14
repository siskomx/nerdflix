use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    library_selection::{select_libraries, LibraryMode, LibrarySource, RunningLibrary},
    preferences::browser_address,
    VERSION,
};

#[derive(Deserialize)]
struct Request {
    version: u32,
    generation: u64,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Action {
    LibrarySelection {
        mode: LibraryMode,
        sources: Vec<LibrarySource>,
        running: Option<RunningLibrary>,
        selected: Vec<String>,
    },
    DeviceCatalog {
        files: Vec<DeviceFile>,
        kind: Option<MediaKind>,
        #[serde(default)]
        query: String,
    },
    BrowserNavigation {
        url: String,
        page: Option<String>,
        #[serde(default)]
        shield: bool,
        #[serde(default)]
        redirect: bool,
    },
    LiveSelection {
        visible: Vec<String>,
        favourites: Vec<String>,
        recent: Vec<String>,
        current: Option<String>,
    },
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MediaKind {
    Video,
    Audio,
    Photo,
}

pub fn media_kind(name: &str) -> Option<MediaKind> {
    let (_, extension) = name.rsplit_once('.')?;
    match extension.to_ascii_lowercase().as_str() {
        "mp4" | "m4v" | "webm" | "mov" | "mkv" | "ts" | "avi" | "mpg" | "mpeg" => {
            Some(MediaKind::Video)
        }
        "mp3" | "m4a" | "aac" | "wav" | "ogg" | "flac" | "opus" => Some(MediaKind::Audio),
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "avif" | "bmp" | "heic" => Some(MediaKind::Photo),
        _ => None,
    }
}

#[derive(Deserialize)]
struct DeviceFile {
    id: String,
    name: String,
}

#[derive(Serialize)]
struct DeviceCard {
    id: String,
    title: String,
    kind: MediaKind,
    series: Option<String>,
    season: Option<u32>,
    episode: Option<u32>,
}

fn device_card(file: DeviceFile) -> Option<DeviceCard> {
    if file.id.is_empty()
        || file.id.len() > 128
        || !file
            .id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        || file.name.is_empty()
        || file.name.contains(['/', '\\'])
        || file.name.chars().any(char::is_control)
    {
        return None;
    }
    let kind = media_kind(&file.name)?;
    let (base, _) = file.name.rsplit_once('.')?;
    let (series, season, episode) =
        episode(base).map_or((None, None, None), |(show, season, episode)| {
            (
                Some(show.replace(['.', '_'], " ").trim().to_owned()),
                Some(season),
                Some(episode),
            )
        });
    Some(DeviceCard {
        id: file.id,
        title: base.replace(['.', '_'], " "),
        kind,
        series,
        season,
        episode,
    })
}

fn episode(name: &str) -> Option<(&str, u32, u32)> {
    let bytes = name.as_bytes();
    for index in 1..bytes.len() {
        if !matches!(bytes[index], b's' | b'S')
            || !matches!(bytes[index - 1], b' ' | b'.' | b'_' | b'-')
        {
            continue;
        }
        let season: String = bytes[index + 1..]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .map(|&b| b as char)
            .collect();
        let offset = index + 1 + season.len();
        if !matches!(bytes.get(offset), Some(b'e' | b'E')) {
            continue;
        }
        let episode: String = bytes[offset + 1..]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .map(|&b| b as char)
            .collect();
        if let (Ok(season), Ok(episode)) = (season.parse(), episode.parse()) {
            return Some((&name[..index - 1], season, episode));
        }
    }
    None
}

fn catalogue(files: Vec<DeviceFile>, kind: Option<MediaKind>, query: &str) -> Vec<DeviceCard> {
    let query: String = query.trim().to_lowercase().chars().take(200).collect();
    let mut seen = HashSet::new();
    let mut cards: Vec<_> = files
        .into_iter()
        .take(20_000)
        .filter_map(device_card)
        .filter(|card| {
            kind.is_none_or(|kind| card.kind == kind)
                && seen.insert(card.id.clone())
                && (query.is_empty() || card.title.to_lowercase().contains(&query))
        })
        .collect();
    cards.sort_by_cached_key(|item| {
        (
            item.series.as_deref().unwrap_or(&item.title).to_lowercase(),
            item.season,
            item.episode,
            item.title.to_lowercase(),
            item.id.clone(),
        )
    });
    cards
}

fn browser(url: &str, page: Option<&str>, shield: bool, redirect: bool) -> Value {
    let Some(url) = browser_address(url) else {
        return json!({"allowed": false, "reason": "invalid_address"});
    };
    if shield {
        let host = url.host_str().unwrap_or_default();
        let tracked = [
            "doubleclick.net",
            "googlesyndication.com",
            "adnxs.com",
            "scorecardresearch.com",
            "googletagmanager.com",
            "popads.net",
            "taboola.com",
            "outbrain.com",
        ];
        if tracked.iter().any(|domain| {
            host == *domain
                || host
                    .strip_suffix(domain)
                    .is_some_and(|prefix| prefix.ends_with('.'))
        }) {
            return json!({"allowed": false, "reason": "blocked_host"});
        }
        if redirect
            && page
                .and_then(browser_address)
                .is_some_and(|page| page.origin() != url.origin())
        {
            return json!({"allowed": false, "reason": "cross_origin_redirect"});
        }
    }
    json!({"allowed":true,"url":url.as_str()})
}

pub fn dispatch(input: Value) -> Result<Value, &'static str> {
    let request: Request = serde_json::from_value(input).map_err(|_| "malformed_request")?;
    if request.version != VERSION {
        return Err("unsupported_version");
    }
    let result = match request.action {
        Action::LibrarySelection {
            mode,
            sources,
            running,
            selected,
        } => json!(select_libraries(mode, &sources, running.as_ref(), &selected)?),
        Action::DeviceCatalog { files, kind, query } => json!(catalogue(files, kind, &query)),
        Action::BrowserNavigation {
            url,
            page,
            shield,
            redirect,
        } => browser(&url, page.as_deref(), shield, redirect),
        Action::LiveSelection {
            visible,
            favourites,
            recent,
            current,
        } => {
            let positions: HashMap<_, _> = visible.iter().map(|id| (id.as_str(), ())).collect();
            let selected = current
                .as_deref()
                .filter(|id| positions.contains_key(id))
                .or_else(|| {
                    visible
                        .iter()
                        .find(|id| favourites.contains(id))
                        .map(String::as_str)
                })
                .or_else(|| visible.first().map(String::as_str));
            let mut seen = HashSet::new();
            let rail: Vec<_> = recent
                .into_iter()
                .filter(|id| positions.contains_key(id.as_str()) && seen.insert(id.clone()))
                .take(20)
                .collect();
            json!({"selected":selected,"recent":rail})
        }
    };
    Ok(json!({"version": VERSION,"generation":request.generation,"result":result}))
}

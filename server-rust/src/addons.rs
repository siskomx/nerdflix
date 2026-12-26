//! Add-ons for the Web section: the built-in Internet Archive, and remote add-ons that speak the
//! open Stremio add-on format (JSON over HTTP). Add-ons never run code here, and only direct
//! http(s) video links are used. Torrent links are counted and skipped.
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicU64, Ordering::Relaxed},
    },
    time::Duration,
};

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use regex::Regex;
use reqwest::header::{HeaderMap, HeaderValue};
use serde_json::{Value, json};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use url::Url;

use crate::{
    http::{ApiError, ApiResult, Shared},
    network, scanner,
};

pub const ARCHIVE: &str = "archive";
pub const ARCHIVE_ROOT: &str = "https://archive.org/";
/// Clients ask for the next page only after a full one.
const PAGE: usize = 200;
pub const MAX_SAVE: u64 = 200 << 30;
pub const FULL: &str = "There is not enough free space in that library";
const SEGMENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');
/// Curated collections only: the rest of the site is open to any upload.
const COLLECTIONS: &[(&str, &str)] = &[
    ("Feature films", "collection:feature_films"),
    (
        "Spanish films",
        "collection:feature_films AND language:(spa OR spanish)",
    ),
    ("Comedy", "collection:Comedy_Films"),
    ("Film noir", "collection:Film_Noir"),
    ("Sci-fi and horror", "collection:SciFi_Horror"),
    ("Silent films", "collection:silent_films"),
    ("Classic TV", "collection:classic_tv"),
    ("Cartoons", "collection:classic_cartoons"),
    ("Prelinger Archives", "collection:prelinger"),
];
static MARKUP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]*>").unwrap());
static YEAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:18|19|20)[0-9]{2}").unwrap());

#[derive(Clone)]
pub enum Addon {
    Archive,
    Remote(Value),
}

impl Addon {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Archive => ARCHIVE,
            Self::Remote(_) => "addon",
        }
    }

    /// The category names that clients show and send back.
    pub fn labels(&self) -> Vec<String> {
        match self {
            Self::Archive => COLLECTIONS.iter().map(|(name, _)| (*name).into()).collect(),
            Self::Remote(manifest) => browsable(manifest).map(catalog_label).collect(),
        }
    }

    /// `all` adds archive.org videos without a license label.
    pub async fn browse(
        &self,
        root: &Url,
        label: &str,
        page: usize,
        all: bool,
    ) -> ApiResult<Vec<Value>> {
        match self {
            Self::Archive => archive_list(root, label, None, page, all).await,
            Self::Remote(manifest) => {
                let catalog = browsable(manifest)
                    .find(|catalog| label.is_empty() || catalog_label(catalog) == label);
                let Some(catalog) = catalog else {
                    return Ok(Vec::new());
                };
                let mut skip = page * PAGE;
                let pages = has_extra(catalog, "skip");
                if skip > 0 && !pages {
                    return Ok(Vec::new());
                }
                // Add-ons choose their own page size, usually 100.
                let mut posts = Vec::new();
                for _ in 0..4 {
                    let extra = (skip > 0).then(|| format!("skip={skip}"));
                    let batch = match remote_list(root, catalog, extra).await {
                        Ok(batch) => batch,
                        Err(error) if posts.is_empty() => return Err(error),
                        Err(_) => break,
                    };
                    skip += batch.len();
                    let last = batch.is_empty() || !pages;
                    posts.extend(batch);
                    if last || posts.len() >= PAGE {
                        break;
                    }
                }
                Ok(posts)
            }
        }
    }

    pub async fn search(&self, root: &Url, term: &str, all: bool) -> ApiResult<Vec<Value>> {
        match self {
            Self::Archive => archive_list(root, "", Some(term), 0, all).await,
            Self::Remote(manifest) => {
                let mut posts = Vec::new();
                for catalog in catalogs(manifest)
                    .filter(|catalog| has_extra(catalog, "search"))
                    .take(4)
                {
                    let extra = format!("search={}", utf8_percent_encode(term, SEGMENT));
                    posts.extend(
                        remote_list(root, catalog, Some(extra))
                            .await
                            .unwrap_or_default(),
                    );
                }
                Ok(posts)
            }
        }
    }
}

pub struct Stream {
    pub name: String,
    pub quality: Option<String>,
    pub url: Url,
    pub duration: Option<f64>,
    /// Set when the library can index the file, so it can be saved.
    pub extension: Option<String>,
}

#[derive(Default)]
pub struct Detail {
    pub overview: Option<String>,
    pub license: Option<String>,
    pub link: Option<String>,
    pub seasons: Vec<(i64, Vec<Value>)>,
    pub streams: Vec<Stream>,
    /// The streams are different videos, not mirrors of one.
    pub separate: bool,
    /// Links that this server does not play, such as torrents.
    pub skipped: usize,
}

/// Unit tests serve their fixtures from this computer.
fn trusted(url: &Url) -> Option<&str> {
    if cfg!(test) { url.host_str() } else { None }
}

pub fn allowed(url: &Url) -> bool {
    cfg!(test) || network::host_is_public(url)
}

async fn fetch(url: Url, seconds: u64) -> ApiResult<Value> {
    let limit = Duration::from_secs(seconds);
    let call = async {
        let response = network::get(url.clone(), HeaderMap::new(), trusted(&url), limit).await?;
        if !response.status().is_success() {
            return Err("it refused the request");
        }
        let bytes = network::read(response, 16 << 20).await?;
        serde_json::from_slice(&bytes).map_err(|_| "it returned invalid data")
    };
    tokio::time::timeout(limit, call)
        .await
        .unwrap_or(Err("timed out"))
        .map_err(|error| ApiError::upstream(format!("The add-on did not answer: {error}")))
}

/// Metadata fields are a string, a number, or a list of strings.
fn first(value: &Value) -> Option<String> {
    let value = match value.as_array() {
        Some(list) => list.first()?,
        None => value,
    };
    value
        .as_str()
        .map(|text| text.trim().to_owned())
        .or_else(|| value.as_i64().map(|number| number.to_string()))
        .filter(|text| !text.is_empty())
}

fn plain(value: &Value) -> Option<String> {
    first(value).map(|text| {
        MARKUP
            .replace_all(&text, " ")
            .replace("&amp;", "&")
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .replace("&nbsp;", " ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    })
}

/// "5504.57" or "91:44".
fn seconds(value: &Value) -> Option<f64> {
    first(value)?
        .split(':')
        .try_fold(0.0, |total, part| {
            Some(total * 60.0 + part.parse::<f64>().ok()?)
        })
        .filter(|seconds| *seconds > 0.0)
}

fn clip(text: &str, limit: usize) -> String {
    text.trim().chars().take(limit).collect()
}

pub fn library_extension(name: &str) -> Option<String> {
    let extension = name.rsplit_once('.')?.1.to_ascii_lowercase();
    matches!(
        extension.as_str(),
        "mp4" | "mkv" | "m4v" | "avi" | "webm" | "mov"
    )
    .then_some(extension)
}

// Internet Archive

fn archive_query(label: &str, term: Option<&str>, all: bool) -> String {
    let scope = COLLECTIONS
        .iter()
        .find(|(name, _)| *name == label)
        .map_or_else(
            || {
                // The educational shorts would fill the first pages. They have their own category.
                COLLECTIONS
                    .iter()
                    .filter(|(name, _)| term.is_some() || *name != "Prelinger Archives")
                    .map(|(_, query)| format!("({query})"))
                    .collect::<Vec<_>>()
                    .join(" OR ")
            },
            |(_, query)| (*query).into(),
        );
    // Lowercase words only, so nothing typed can act as a query operator.
    let words = term
        .unwrap_or("")
        .to_lowercase()
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .take(12)
        .collect::<Vec<_>>()
        .join(" AND ");
    let words = if words.is_empty() {
        String::new()
    } else {
        format!(" AND (title:({words}) OR creator:({words}))")
    };
    let license = if all {
        ""
    } else {
        "licenseurl:*creativecommons.org* AND "
    };
    format!("mediatype:movies AND {license}-access-restricted-item:true AND ({scope}){words}")
}

async fn archive_list(
    root: &Url,
    label: &str,
    term: Option<&str>,
    page: usize,
    all: bool,
) -> ApiResult<Vec<Value>> {
    let mut url = root
        .join("advancedsearch.php")
        .map_err(ApiError::internal)?;
    url.query_pairs_mut()
        .append_pair("q", &archive_query(label, term, all))
        .extend_pairs(
            ["identifier", "title", "year", "date", "description"].map(|name| ("fl[]", name)),
        )
        .append_pair("sort[]", "downloads desc")
        .append_pair("rows", &PAGE.to_string())
        .append_pair("page", &(page + 1).to_string())
        .append_pair("output", "json");
    let found = fetch(url, 20).await?;
    Ok(found["response"]["docs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let id = item["identifier"].as_str()?;
            Some(json!({
                "id": id, "title": plain(&item["title"]).unwrap_or_else(|| id.into()),
                "year": archive_year(item), "overview": plain(&item["description"]),
                "poster": format!("{ARCHIVE_ROOT}services/img/{}", utf8_percent_encode(id, SEGMENT)),
            }))
        })
        .collect())
}

fn archive_year(item: &Value) -> Option<String> {
    ["year", "date"]
        .iter()
        .filter_map(|field| first(&item[field]))
        .find_map(|text| YEAR.find(&text).map(|year| year.as_str().to_owned()))
}

/// The film's own name and year, without what uploaders add to them.
pub fn film_name(title: &str, year: Option<i64>) -> (String, Option<i64>) {
    static EXTRA: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\([^)]*\)|\[[^\]]*\]|\b(?:full (?:movie|film|length)|public domain|in color|colori[sz]ed|restored|1080p|720p|480p|hd)\b").unwrap()
    });
    // The upload form's year is sometimes that of the upload.
    let named = YEAR
        .find_iter(title)
        .last()
        .filter(|found| found.start() > 0)
        .and_then(|found| found.as_str().parse().ok());
    let mut name = EXTRA.replace_all(title, " ").into_owned();
    if let Some(named) = named {
        let text: String = i64::to_string(&named);
        if let Some(short) = name.trim_end().strip_suffix(&text) {
            name = short.into();
        }
    }
    let name = name.trim_matches(|ch: char| !ch.is_alphanumeric() && ch != '!' && ch != '?');
    (name.into(), named.or(year))
}

fn license_name(url: &str) -> String {
    let url = url.to_lowercase();
    if url.contains("publicdomain/zero") {
        "CC0 (no rights reserved)".into()
    } else if url.contains("publicdomain") {
        "Public domain".into()
    } else if let Some(code) = url
        .split("/licenses/")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
    {
        format!("Creative Commons {}", code.to_uppercase())
    } else {
        "See the item page".into()
    }
}

fn archive_detail(root: &Url, id: &str, item: &Value) -> Detail {
    let meta = &item["metadata"];
    let mut files: Vec<_> = item["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|file| file["private"].as_str() != Some("true"))
        .filter_map(|file| {
            let name = file["name"].as_str()?;
            let extension = name.rsplit_once('.')?.1.to_ascii_lowercase();
            let playable = library_extension(name).is_some()
                || matches!(extension.as_str(), "mpg" | "mpeg" | "ogv");
            let size = first(&file["size"])?.parse::<u64>().ok()?;
            if !playable || size == 0 {
                return None;
            }
            let height = first(&file["height"])
                .and_then(|text| text.parse::<u32>().ok())
                .filter(|height| *height > 0);
            // Every version of a video names the upload that it was made from.
            let video = first(&file["original"]).unwrap_or_else(|| name.into());
            let video = video
                .rsplit_once('.')
                .map_or(video.as_str(), |(stem, _)| stem);
            Some((
                (name, seconds(&file["length"])),
                extension,
                size,
                height,
                video.to_owned(),
            ))
        })
        .collect();
    // An upload can hold one film in several formats, or a whole series.
    let separate = files.iter().any(|file| file.4 != files[0].4);
    files.sort_by_key(|(name, extension, _, height, video)| {
        (
            if separate {
                video.clone()
            } else {
                String::new()
            },
            extension != "mp4",
            std::cmp::Reverse(height.unwrap_or(0)),
            name.0.to_owned(),
        )
    });
    if separate {
        files.dedup_by(|next, kept| next.4 == kept.4);
    }
    let streams = files
        .into_iter()
        .filter_map(|((name, duration), extension, size, height, video)| {
            let mut url = root.join("download/").ok()?;
            url.path_segments_mut()
                .ok()?
                .pop_if_empty()
                .push(id)
                .extend(name.split('/'));
            let format = extension.to_uppercase();
            let size = if size >= 1_000_000_000 {
                format!("{:.1} GB", size as f64 / 1e9)
            } else {
                format!("{} MB", (size / 1_000_000).max(1))
            };
            let height = height.map(|height| format!("{height}p"));
            Some(Stream {
                name: if separate {
                    clip(video.rsplit('/').next().unwrap_or(&video), 80)
                } else {
                    format
                },
                quality: Some(height.map_or(size.clone(), |height| format!("{height} · {size}"))),
                url,
                duration,
                extension: library_extension(name),
            })
        })
        .collect();
    Detail {
        overview: plain(&meta["description"]),
        license: first(&meta["licenseurl"]).map(|url| license_name(&url)),
        link: Some(format!(
            "{ARCHIVE_ROOT}details/{}",
            utf8_percent_encode(id, SEGMENT)
        )),
        streams,
        separate,
        ..Detail::default()
    }
}

pub async fn archive_item(root: &Url, id: &str) -> ApiResult<Detail> {
    let mut url = root.join("metadata/").map_err(ApiError::internal)?;
    url.path_segments_mut()
        .map_err(|()| ApiError::missing())?
        .pop_if_empty()
        .push(id);
    let item = fetch(url, 20).await?;
    if !item["metadata"].is_object() {
        return Err(ApiError::not_found(
            "The Internet Archive no longer has this item",
        ));
    }
    Ok(archive_detail(root, id, &item))
}

// Remote add-ons

fn list<'a>(value: &'a Value, field: &str) -> impl Iterator<Item = &'a Value> + use<'a> {
    value[field].as_array().into_iter().flatten()
}

fn contains(value: &Value, field: &str, wanted: &str) -> bool {
    list(value, field).any(|entry| entry.as_str() == Some(wanted))
}

fn catalogs(manifest: &Value) -> impl Iterator<Item = &Value> {
    list(manifest, "catalogs")
        .filter(|catalog| catalog["type"].is_string() && catalog["id"].is_string())
        .take(40)
}

fn has_extra(catalog: &Value, name: &str) -> bool {
    list(catalog, "extra").any(|extra| extra["name"].as_str() == Some(name))
        || contains(catalog, "extraSupported", name)
}

/// Catalogs that need no input, unlike those that only answer a search.
fn browsable(manifest: &Value) -> impl Iterator<Item = &Value> {
    catalogs(manifest).filter(|catalog| {
        list(catalog, "extra").all(|extra| extra["isRequired"].as_bool() != Some(true))
            && list(catalog, "extraRequired").next().is_none()
    })
}

fn catalog_label(catalog: &Value) -> String {
    let kind = catalog["type"].as_str().unwrap_or("");
    let name = catalog["name"]
        .as_str()
        .or_else(|| catalog["id"].as_str())
        .unwrap_or("");
    clip(&format!("{} · {kind}", clip(name, 28)), 40)
}

/// Whether the manifest says that the add-on answers this resource for this title.
fn supports(manifest: &Value, resource: &str, kind: &str, id: &str) -> bool {
    let prefix = |entry: &Value| {
        entry["idPrefixes"]
            .as_array()
            .or_else(|| manifest["idPrefixes"].as_array())
            .is_none_or(|prefixes| {
                prefixes.is_empty()
                    || prefixes
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|prefix| id.starts_with(prefix))
            })
    };
    list(manifest, "resources").any(|entry| {
        let named = entry.as_str().or_else(|| entry["name"].as_str()) == Some(resource);
        let types = if entry["types"].is_array() {
            entry
        } else {
            manifest
        };
        named && contains(types, "types", kind) && prefix(entry)
    })
}

fn resource_url(root: &Url, parts: &[&str], extra: Option<String>) -> ApiResult<Url> {
    let mut path: Vec<_> = parts
        .iter()
        .map(|part| utf8_percent_encode(part, SEGMENT).to_string())
        .collect();
    path.extend(extra);
    root.join(&format!("{}.json", path.join("/")))
        .map_err(|_| ApiError::bad("bad add-on address"))
}

fn post_year(value: &Value) -> Option<String> {
    first(value).and_then(|text| YEAR.find(&text).map(|year| year.as_str().to_owned()))
}

async fn remote_list(root: &Url, catalog: &Value, extra: Option<String>) -> ApiResult<Vec<Value>> {
    let kind = catalog["type"].as_str().unwrap_or("");
    let id = catalog["id"].as_str().unwrap_or("");
    let found = fetch(resource_url(root, &["catalog", kind, id], extra)?, 12).await?;
    Ok(list(&found, "metas")
        .take(500)
        .filter_map(|item| {
            let kind = item["type"].as_str().unwrap_or(kind);
            Some(json!({
                "id": format!("{kind}/{}", item["id"].as_str()?), "title": item["name"],
                "year": post_year(&item["releaseInfo"]), "poster": item["poster"],
                "overview": plain(&item["description"]), "rating": item["imdbRating"],
                "type": kind,
            }))
        })
        .collect())
}

pub fn manifest_url(input: &str) -> ApiResult<Url> {
    let input = input.trim();
    let input = input
        .strip_prefix("stremio://")
        .map_or_else(|| input.to_owned(), |rest| format!("https://{rest}"));
    let mut url = network::http_url(&input).map_err(ApiError::bad)?;
    url.set_fragment(None);
    if !url.path().ends_with("/manifest.json") {
        let path = url.path().trim_end_matches('/');
        let path = path.strip_suffix("/configure").unwrap_or(path);
        url.set_path(&format!("{path}/manifest.json"));
    }
    if url.as_str().len() > 4000 || !allowed(&url) {
        return Err(ApiError::bad("A public http(s) add-on link is required"));
    }
    Ok(url)
}

pub async fn manifest(url: &Url) -> ApiResult<(String, Value)> {
    let raw = fetch(url.clone(), 12).await?;
    let name = raw["name"]
        .as_str()
        .map(|name| clip(name, 40))
        .filter(|name| !name.is_empty() && raw["id"].is_string())
        .ok_or_else(|| ApiError::bad("That link is not an add-on"))?;
    if raw["behaviorHints"]["configurationRequired"].as_bool() == Some(true) {
        return Err(ApiError::bad(
            "Set up this add-on on its own page first, then paste the link that it gives you",
        ));
    }
    let kept: serde_json::Map<_, _> = ["types", "resources", "idPrefixes", "catalogs"]
        .into_iter()
        .map(|field| (field.to_owned(), raw[field].clone()))
        .collect();
    let kept = Value::Object(kept);
    let streams = list(&kept, "resources")
        .any(|entry| entry.as_str().or_else(|| entry["name"].as_str()) == Some("stream"));
    if !streams && catalogs(&kept).next().is_none() {
        return Err(ApiError::bad(
            "This add-on offers no catalogs or videos that Nerdflix can use",
        ));
    }
    if kept.to_string().len() > 500_000 {
        return Err(ApiError::bad("This add-on's description is too large"));
    }
    Ok((name, kept))
}

fn episodes(meta: &Value, kind: &str) -> Vec<(i64, Vec<Value>)> {
    let show = meta["name"].as_str().unwrap_or("Episode");
    let mut seasons = BTreeMap::<i64, Vec<(i64, Value)>>::new();
    for (index, video) in list(meta, "videos").take(3000).enumerate() {
        let Some(id) = video["id"].as_str() else {
            continue;
        };
        let season = video["season"].as_i64();
        let episode = video["episode"]
            .as_i64()
            .or_else(|| video["number"].as_i64())
            .unwrap_or(index as i64 + 1);
        let title = video["title"]
            .as_str()
            .or_else(|| video["name"].as_str())
            .unwrap_or("");
        // The library reads the same pattern from a saved file's name.
        let title = match season {
            Some(season) => format!("{show} S{season:02}E{episode:02} {title}"),
            None => format!("{show} · {title}"),
        };
        seasons.entry(season.unwrap_or(1)).or_default().push((
            episode,
            json!({"id": format!("{kind}/{id}"), "title": title.trim(), "poster": video["thumbnail"],
                "overview": video["overview"], "type": "episodes"}),
        ));
    }
    seasons
        .into_iter()
        .take(60)
        .map(|(season, mut list)| {
            list.sort_by_key(|(episode, _)| *episode);
            (season, list.into_iter().map(|(_, post)| post).collect())
        })
        .collect()
}

fn streams(addon: &str, found: &Value, detail: &mut Detail) {
    for stream in list(found, "streams").take(200) {
        let url = stream["url"]
            .as_str()
            .filter(|url| url.len() <= 2900)
            .and_then(|url| network::http_url(url).ok())
            .filter(allowed)
            .filter(|_| !stream["behaviorHints"]["proxyHeaders"].is_object());
        let Some(url) = url else {
            detail.skipped += 1;
            continue;
        };
        let note = ["description", "title", "name"]
            .iter()
            .find_map(|field| stream[field].as_str())
            .and_then(|text| text.lines().find(|line| !line.trim().is_empty()))
            .map(|line| clip(line, 60));
        let extension = stream["behaviorHints"]["filename"]
            .as_str()
            .and_then(library_extension)
            .or_else(|| library_extension(url.path()));
        detail.streams.push(Stream {
            name: clip(addon, 40),
            quality: note,
            url,
            duration: None,
            extension,
        });
    }
}

/// Titles come from one add-on, and any add-on may know where to play them.
pub async fn remote_item(addons: &[(String, Url, Value)], key: &str) -> ApiResult<Detail> {
    let (kind, id) = key.split_once('/').ok_or_else(ApiError::missing)?;
    let mut detail = Detail::default();
    for (_, root, manifest) in addons {
        if !supports(manifest, "meta", kind, id) {
            continue;
        }
        let Ok(found) = fetch(resource_url(root, &["meta", kind, id], None)?, 8).await else {
            continue;
        };
        if found["meta"].is_object() {
            detail.overview = plain(&found["meta"]["description"]);
            detail.seasons = episodes(&found["meta"], kind);
            break;
        }
    }
    if !detail.seasons.is_empty() {
        return Ok(detail);
    }
    for (name, root, manifest) in addons {
        if supports(manifest, "stream", kind, id)
            && let Ok(found) = fetch(resource_url(root, &["stream", kind, id], None)?, 12).await
        {
            streams(name, &found, &mut detail);
        }
    }
    detail.streams.truncate(24);
    Ok(detail)
}

// Saving to a library

#[derive(Default)]
pub struct Progress {
    pub done: AtomicU64,
    pub total: AtomicU64,
}

struct Save {
    item: String,
    title: String,
    state: &'static str,
    error: Option<String>,
    /// Set for a copy from another server, which can continue later.
    copy: Option<i64>,
    progress: Arc<Progress>,
    task: Option<tokio::task::AbortHandle>,
}

#[derive(Default)]
pub struct Saves {
    next: AtomicU64,
    list: Mutex<BTreeMap<u64, Save>>,
    turn: tokio::sync::Mutex<()>,
}

impl Saves {
    pub fn view(&self) -> Value {
        let list = self.list.lock().unwrap();
        json!(
            list.iter()
                .rev()
                .map(|(id, save)| json!({
                    "id": id, "item": save.item, "title": save.title, "state": save.state, "error": save.error,
                    "done": save.progress.done.load(Relaxed), "total": save.progress.total.load(Relaxed),
                    "canRetry": save.copy.is_some() && save.state == "failed",
                }))
                .collect::<Vec<_>>()
        )
    }

    /// Stops a download, or clears a finished one. An unfinished file is removed with its task.
    /// Gives the copy that it belonged to, if any.
    pub async fn remove(&self, id: u64) -> Option<Option<i64>> {
        let removed = self.list.lock().unwrap().remove(&id)?;
        if let Some(task) = removed.task {
            task.abort();
            // It may be in the middle of a write. Its file can only be removed afterwards.
            for _ in 0..100 {
                if task.is_finished() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
        // One that has just finished has nothing left to continue or remove.
        Some(removed.copy.filter(|_| removed.state != "saved"))
    }

    /// The copy behind a stopped entry. Starting it again replaces the entry.
    pub fn stopped_copy(&self, id: u64) -> Option<i64> {
        self.list
            .lock()
            .unwrap()
            .get(&id)
            .filter(|save| save.state == "failed")?
            .copy
    }

    fn update(&self, id: u64, state: &'static str, error: Option<String>) {
        if let Some(save) = self.list.lock().unwrap().get_mut(&id) {
            save.state = state;
            save.error = error;
        }
    }
}

pub fn file_name(title: &str, year: Option<i64>, extension: &str) -> ApiResult<String> {
    let mut title = title.replace(['/', '\\'], " ");
    // The library takes the year from the end of the name.
    if let Some(year) = year.filter(|year| !title.contains(&year.to_string())) {
        title = format!("{} ({year})", clip(&title, 150));
    }
    scanner::upload_name(&format!("{}.{extension}", clip(&title, 160)))
        .ok_or_else(|| ApiError::bad("bad file name"))
}

pub fn start_save(
    state: &Shared,
    item: String,
    title: String,
    url: Url,
    name: String,
    staged: scanner::Staged,
) -> ApiResult<u64> {
    queue(state, item, title, None, move |progress| async move {
        download(url, name, staged, &progress).await
    })
}

/// Runs `work` when its turn comes, then adds what it saved to the library.
pub fn queue<F, Run>(
    state: &Shared,
    item: String,
    title: String,
    copy: Option<i64>,
    work: F,
) -> ApiResult<u64>
where
    F: FnOnce(Arc<Progress>) -> Run + Send + 'static,
    Run: Future<Output = Result<(), String>> + Send,
{
    let mut list = state.saves.list.lock().unwrap();
    let busy = |save: &&Save| matches!(save.state, "queued" | "saving");
    if list
        .values()
        .filter(busy)
        .any(|save| save.item == item && save.title == title)
    {
        return Err(ApiError::bad("This is already being saved"));
    }
    if copy.is_some() {
        // Its file is already partly here, so a full list must not turn it away.
        list.retain(|_, save| save.copy != copy);
    } else if list.values().filter(busy).count() >= 50 {
        return Err(ApiError::rate("Too many downloads are waiting"));
    }
    while list.len() >= 60 {
        let Some(old) = list
            .iter()
            .find(|(_, save)| {
                save.state == "saved" || (save.state == "failed" && save.copy.is_none())
            })
            .map(|(id, _)| *id)
        else {
            break;
        };
        list.remove(&old);
    }
    let id = state.saves.next.fetch_add(1, Relaxed) + 1;
    let progress = Arc::new(Progress::default());
    let task = tokio::spawn({
        let (state, progress) = (state.clone(), progress.clone());
        async move {
            let result = {
                // One at a time, to leave the connection free for playback.
                let _turn = state.saves.turn.lock().await;
                state.saves.update(id, "saving", None);
                work(progress).await
            };
            match result {
                Ok(()) => {
                    let _ = scanner::rescan(&state).await;
                    state.saves.update(id, "saved", None);
                    crate::metadata::update(&state).await;
                }
                Err(error) => state.saves.update(id, "failed", Some(error)),
            }
        }
    });
    list.insert(
        id,
        Save {
            item,
            title,
            state: "queued",
            error: None,
            copy,
            progress,
            task: Some(task.abort_handle()),
        },
    );
    Ok(id)
}

/// Continues only from where the first answer stopped, in the same file.
fn resumes(response: &reqwest::Response, done: u64, total: u64) -> bool {
    response.status() == reqwest::StatusCode::PARTIAL_CONTENT
        && response
            .headers()
            .get("content-range")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|range| range == format!("bytes {done}-{}/{total}", total - 1))
}

async fn download(
    url: Url,
    name: String,
    staged: scanner::Staged,
    progress: &Progress,
) -> Result<(), String> {
    let scanner::Staged {
        mut file,
        path,
        folder,
    } = staged;
    let write = |error: std::io::Error| format!("Could not write the file: {error}");
    let (mut done, mut total, mut failures) = (0_u64, 0_u64, 0_u32);
    // The furthest point of any attempt, and how much this disk can take.
    let (mut best, mut budget) = (0_u64, MAX_SAVE);
    let mut problem = String::new();
    while failures < 5 {
        if failures > 0 {
            tokio::time::sleep(Duration::from_secs(if cfg!(test) {
                0
            } else {
                1 << failures
            }))
            .await;
        }
        failures += 1;
        let mut headers = HeaderMap::new();
        if done > 0 {
            headers.insert(
                "range",
                HeaderValue::from_str(&format!("bytes={done}-")).map_err(|e| e.to_string())?,
            );
        }
        let answer =
            network::get(url.clone(), headers, trusted(&url), Duration::from_secs(30)).await;
        let mut response = match answer {
            Ok(response) => response,
            Err(error) => {
                problem = error.into();
                continue;
            }
        };
        if response.status().is_client_error() {
            return Err(format!(
                "The site refused the download ({})",
                response.status().as_u16()
            ));
        }
        if !response.status().is_success() {
            problem = format!("the site answered {}", response.status().as_u16());
            continue;
        }
        if done == 0 || !resumes(&response, done, total) {
            let kind = response
                .headers()
                .get("content-type")
                .and_then(|value| value.to_str().ok())
                .unwrap_or("");
            if kind.starts_with("text/") || kind.contains("json") || kind.contains("mpegurl") {
                return Err("The link is not a video file".into());
            }
            file.set_len(0).await.map_err(write)?;
            file.rewind().await.map_err(write)?;
            done = 0;
            total = response.content_length().unwrap_or(0);
            progress.total.store(total, Relaxed);
            let free = {
                let folder = folder.clone();
                tokio::task::spawn_blocking(move || fs2::available_space(folder))
                    .await
                    .ok()
                    .and_then(Result::ok)
            };
            // Leaves 1 GB for everything else on the disk.
            budget = free.map_or(MAX_SAVE, |free| MAX_SAVE.min(free.saturating_sub(1 << 30)));
            if total > budget {
                return Err(FULL.into());
            }
        }
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    done += chunk.len() as u64;
                    // Not every site says how long its file is.
                    if done > budget {
                        return Err(FULL.into());
                    }
                    file.write_all(&chunk).await.map_err(write)?;
                    progress.done.store(done, Relaxed);
                }
                Ok(None) if done > 0 && (total == 0 || done == total) => {
                    // Syncing alone does not report a write that failed just before it.
                    file.flush().await.map_err(write)?;
                    file.sync_all().await.map_err(write)?;
                    drop(file);
                    return scanner::place(path, folder, name, false)
                        .await
                        .map(|_| ())
                        .map_err(|_| "Could not add the file to the library".into());
                }
                _ => {
                    problem = "the download was interrupted".into();
                    break;
                }
            }
        }
        // A server that stops now and then still gets there. One that always starts over does not.
        if done > best + (8 << 20) {
            best = done;
            failures = 1;
        }
    }
    Err(format!("The download failed: {problem}"))
}

pub async fn free_name(folder: &std::path::Path, name: &str) -> ApiResult<()> {
    let path: PathBuf = folder.join(name);
    if tokio::fs::try_exists(path).await.unwrap_or(false) {
        return Err(ApiError::bad("This file is already in that library"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_queries_keep_typed_text_out_of_the_syntax() {
        let query = archive_query("Film noir", Some("D.O.A. OR collection:(x) \"NOT\""), false);
        assert!(query.contains("licenseurl:"));
        assert!(!archive_query("Film noir", None, true).contains("licenseurl:"));
        assert!(query.contains("collection:Film_Noir"));
        assert!(!query.contains("feature_films"));
        assert!(query.ends_with(
            "(title:(d AND o AND a AND or AND collection AND x AND not) OR creator:(d AND o AND a AND or AND collection AND x AND not))"
        ));
        assert!(archive_query("", None, false).contains("feature_films"));
        assert!(!archive_query("", None, false).contains("prelinger"));
        assert!(archive_query("", Some("x"), false).contains("prelinger"));
    }

    #[test]
    fn film_names_lose_what_uploaders_add() {
        for (title, year, name, found) in [
            (
                "House on Haunted Hill",
                Some(1959),
                "House on Haunted Hill",
                Some(1959),
            ),
            (
                "Night of the Living Dead (1968) [HD]",
                Some(2014),
                "Night of the Living Dead",
                Some(1968),
            ),
            ("Charade - Full Movie - 1963", None, "Charade", Some(1963)),
            ("1984", None, "1984", None),
        ] {
            assert_eq!(film_name(title, year), (name.to_owned(), found), "{title}");
        }
        let film = |title: &str, date: &str| json!({"title": title, "release_date": date});
        let results = [
            film("The Fast and the Furious", "2001-06-22"),
            film("The Fast and the Furious", "1954-11-01"),
        ];
        let same = crate::metadata::same_film;
        let old = same(&results, "The Fast And The Furious", Some(1955)).unwrap();
        assert_eq!(old["release_date"], "1954-11-01");
        assert!(same(&results, "The Fast And The Furious", None).is_none());
        assert!(same(&results, "Fast", Some(2001)).is_none());
    }

    #[test]
    fn empty_lists_and_odd_types_are_no_value() {
        for value in [json!([]), json!({}), json!(null), json!([[]]), json!(" ")] {
            assert_eq!(first(&value), None);
        }
        assert_eq!(first(&json!(["a", "b"])).as_deref(), Some("a"));
        let odd = json!({"metadata": {"description": [], "licenseurl": []}, "files": [{"name": "a.mp4", "size": []}]});
        let root = Url::parse(ARCHIVE_ROOT).unwrap();
        assert!(archive_detail(&root, "x", &odd).streams.is_empty());
    }

    /// The site always sends the whole file again and always breaks after 9 MB.
    #[tokio::test]
    async fn a_site_that_never_finishes_is_given_up_on() {
        use axum::{Router, body::Body, response::Response, routing::get};
        let hits = Arc::new(AtomicU64::new(0));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/a.mp4", listener.local_addr().unwrap());
        let router = Router::new().route(
            "/a.mp4",
            get({
                let hits = hits.clone();
                move || async move {
                    hits.fetch_add(1, Relaxed);
                    let stream = async_stream::stream! {
                        for _ in 0..9 { yield Ok(vec![0_u8; 1 << 20]); }
                        yield Err(std::io::Error::other("cut"));
                    };
                    Response::new(Body::from_stream(stream))
                }
            }),
        );
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let folder = tempfile::tempdir().unwrap();
        let (file, path) = tempfile::NamedTempFile::new_in(folder.path())
            .unwrap()
            .into_parts();
        let staged = scanner::Staged {
            file: tokio::fs::File::from_std(file),
            path,
            folder: folder.path().into(),
        };
        let url = Url::parse(&url).unwrap();
        let result = download(url, "a.mp4".into(), staged, &Progress::default()).await;
        assert!(result.unwrap_err().contains("interrupted"));
        assert_eq!(hits.load(Relaxed), 5);
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 0);
    }

    #[test]
    fn archive_items_put_the_best_mp4_first_and_split_series() {
        let root = Url::parse(ARCHIVE_ROOT).unwrap();
        let film = json!({"metadata": {"description": ["<b>Fast</b> &amp; funny"], "licenseurl": "http://creativecommons.org/licenses/publicdomain/"},
            "files": [
                {"name": "a film.mpeg", "size": "3292094468", "height": "480"},
                {"name": "a film_512kb.mp4", "original": "a film.mpeg", "size": "401207987", "height": "240"},
                {"name": "a film.mp4", "original": "a film.mpeg", "size": "575274912", "height": "480", "length": "91:44"},
                {"name": "secret.mp4", "size": "5", "private": "true"},
                {"name": "a film.torrent", "size": "48955"}]});
        let detail = archive_detail(&root, "a_film", &film);
        assert!(!detail.separate);
        assert_eq!(detail.overview.as_deref(), Some("Fast & funny"));
        assert_eq!(detail.license.as_deref(), Some("Public domain"));
        assert_eq!(detail.streams.len(), 3);
        assert_eq!(
            detail.streams[0].url.as_str(),
            "https://archive.org/download/a_film/a%20film.mp4"
        );
        assert_eq!(detail.streams[0].quality.as_deref(), Some("480p · 575 MB"));
        assert_eq!(detail.streams[0].extension.as_deref(), Some("mp4"));
        assert_eq!(detail.streams[0].duration, Some(5504.0));
        assert!(detail.streams[2].extension.is_none());

        let series = json!({"metadata": {}, "files": [
            {"name": "ep2.avi", "size": "9000000"}, {"name": "ep1.avi", "size": "9000000"},
            {"name": "ep1.mp4", "original": "ep1.avi", "size": "8000000"}]});
        let detail = archive_detail(&root, "x", &series);
        assert!(detail.separate);
        assert_eq!(
            detail
                .streams
                .iter()
                .map(|s| (s.name.as_str(), s.extension.as_deref()))
                .collect::<Vec<_>>(),
            [("ep1", Some("mp4")), ("ep2", Some("avi"))]
        );
    }

    #[test]
    fn addon_links_and_manifests_follow_the_format() {
        for (input, expected) in [
            (
                "stremio://a.example.com/k=1/manifest.json",
                "https://a.example.com/k=1/manifest.json",
            ),
            (
                "https://a.example.com/x/configure",
                "https://a.example.com/x/manifest.json",
            ),
            (
                "https://a.example.com",
                "https://a.example.com/manifest.json",
            ),
        ] {
            assert_eq!(manifest_url(input).unwrap().as_str(), expected);
        }
        assert!(manifest_url("file:///etc/passwd").is_err());
        let manifest = json!({"types": ["movie"], "idPrefixes": ["tt"],
            "resources": ["catalog", {"name": "stream", "types": ["series"], "idPrefixes": ["kx"]}],
            "catalogs": [{"type": "movie", "id": "top", "name": "Popular"},
                {"type": "movie", "id": "find", "extra": [{"name": "search", "isRequired": true}]}]});
        assert!(supports(&manifest, "catalog", "movie", "tt1"));
        assert!(!supports(&manifest, "catalog", "movie", "kx1"));
        assert!(supports(&manifest, "stream", "series", "kx1"));
        assert!(!supports(&manifest, "stream", "movie", "kx1"));
        assert_eq!(Addon::Remote(manifest).labels(), ["Popular · movie"]);
    }

    #[test]
    fn torrents_are_skipped_and_episodes_are_named_for_the_library() {
        let mut detail = Detail::default();
        streams(
            "Films",
            &json!({"streams": [{"infoHash": "abc"}, {"url": "magnet:?xt=1"}, {"ytId": "x"},
                {"url": "https://cdn.example.com/v?id=1", "title": "\n1080p\nmore", "behaviorHints": {"filename": "a.MKV"}},
                {"url": "https://cdn.example.com/live.m3u8"}]}),
            &mut detail,
        );
        assert_eq!((detail.streams.len(), detail.skipped), (2, 3));
        assert_eq!(detail.streams[0].quality.as_deref(), Some("1080p"));
        assert_eq!(detail.streams[0].extension.as_deref(), Some("mkv"));
        assert!(detail.streams[1].extension.is_none());
        let seasons = episodes(
            &json!({"name": "Show", "videos": [
                {"id": "tt1:1:2", "season": 1, "episode": 2, "title": "Two"},
                {"id": "tt1:1:1", "season": 1, "number": 1, "name": "One"}]}),
            "series",
        );
        assert_eq!(seasons[0].1[0]["title"], "Show S01E01 One");
        assert_eq!(seasons[0].1[1]["id"], "series/tt1:1:2");
        assert_eq!(
            file_name("AC/DC: Live", Some(1991), "mp4").unwrap(),
            "AC DC_ Live (1991).mp4"
        );
        assert!(file_name("../..", None, "mp4").is_err());
    }
}

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Clone, Copy, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LibraryMode {
    #[default]
    Client,
    Server,
    Mesh,
}

#[derive(Deserialize)]
pub struct LibrarySource {
    pub id: String,
    pub origin: String,
    pub local: bool,
    /// The caller owns profile verification and passes no credentials here.
    pub authenticated: bool,
}

#[derive(Deserialize)]
pub struct RunningLibrary {
    pub id: String,
    pub origin: String,
}

fn origin_key(source: &LibrarySource) -> Option<String> {
    if source.id.trim().is_empty()
        || source.id.trim() != source.id
        || source.id.chars().any(char::is_control)
    {
        return None;
    }
    let url = Url::parse(&source.origin).ok()?;
    let valid = matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none();
    (valid && (!source.local || url.host_str() == Some("127.0.0.1")))
        .then(|| url.origin().ascii_serialization())
}

pub fn select_libraries<'a>(
    mode: LibraryMode,
    sources: &'a [LibrarySource],
    running: Option<&RunningLibrary>,
    selected: &[String],
) -> Result<Vec<&'a str>, &'static str> {
    let mut result = Vec::new();
    let mut origins = HashSet::new();
    let mut ids = HashSet::new();
    if mode != LibraryMode::Client {
        let (local, origin) = running
            .and_then(|running| {
                sources.iter().find_map(|source| {
                    let matches = source.local
                        && source.authenticated
                        && source.id == running.id
                        && source.origin == running.origin;
                    if !matches {
                        return None;
                    }
                    origin_key(source).map(|origin| (source, origin))
                })
            })
            .ok_or("local_library_unavailable")?;
        result.push(local.id.as_str());
        ids.insert(local.id.as_str());
        origins.insert(origin);
    }
    if mode == LibraryMode::Server {
        return Ok(result);
    }

    let mut remotes = HashMap::new();
    for source in sources
        .iter()
        .filter(|source| !source.local && source.authenticated)
    {
        if let Some(origin) = origin_key(source) {
            remotes
                .entry(source.id.as_str())
                .or_insert((source, origin));
        }
    }
    for id in selected {
        if let Some((source, origin)) = remotes.get(id.as_str()) {
            if !ids.contains(id.as_str()) && origins.insert(origin.clone()) {
                ids.insert(source.id.as_str());
                result.push(source.id.as_str());
            }
        }
    }
    Ok(result)
}

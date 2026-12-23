use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub mod browser_filter;
pub mod casting;
pub mod client_actions;
mod client_ops;
pub mod connect;
mod device_sequence;
pub use client_ops::{media_kind, MediaKind};
pub mod library_selection;
pub mod live_selection;
pub mod media_decisions;
pub mod preferences;

pub const VERSION: u32 = 1;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Home,
    Resume,
    Search,
    Watchlist,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Section {
    Resume,
    Recent,
    Movies,
    Shows,
    Saved,
    Results,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Movie,
    Episode,
    Track,
    Show,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Owner {
    server_id: String,
    profile_id: String,
    session: String,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
pub struct Reference {
    owner: Owner,
    kind: Kind,
    id: String,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Progress {
    pos: f64,
    duration: f64,
    watched: bool,
    resumable: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Item {
    kind: Kind,
    id: String,
    tmdb_id: Option<String>,
    season: Option<u32>,
    episode: Option<u32>,
    #[serde(default)]
    watchlist: bool,
    progress: Option<Progress>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Source {
    owner: Owner,
    #[serde(default)]
    rows: HashMap<Section, Vec<Item>>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Action {
    reference: Reference,
    saved: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    version: u32,
    generation: u64,
    mode: Mode,
    #[serde(default)]
    query: String,
    sources: Vec<Source>,
    #[serde(default)]
    selections: HashMap<String, Reference>,
    action: Option<Action>,
}

#[derive(Serialize)]
struct Variant {
    reference: Reference,
    watchlist: bool,
    progress: Option<Progress>,
}

#[derive(Serialize)]
struct Group {
    key: String,
    variants: Vec<Variant>,
    selected: Option<Reference>,
}

#[derive(Serialize)]
struct Row {
    section: Section,
    groups: Vec<Group>,
}

#[derive(Serialize)]
struct Batch {
    version: u32,
    generation: u64,
    mode: Mode,
    query: String,
    rows: Vec<Row>,
    action: Option<Action>,
}

fn opaque(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}

fn numeric(value: &str) -> bool {
    !value.starts_with('0')
        && value.bytes().all(|b| b.is_ascii_digit())
        && value.parse::<i64>().is_ok_and(|id| id > 0)
}

impl Reference {
    fn valid(&self) -> bool {
        opaque(&self.owner.server_id)
            && opaque(&self.owner.profile_id)
            && opaque(&self.owner.session)
            && match self.kind {
                Kind::Show => {
                    !self.id.trim().is_empty()
                        && self.id.len() <= 1024
                        && !self.id.chars().any(char::is_control)
                }
                _ => numeric(&self.id),
            }
    }
}

fn grouping_key(reference: &Reference, item: &Item) -> String {
    if let Some(tmdb) = &item.tmdb_id {
        match (item.kind, item.season, item.episode) {
            (Kind::Movie, _, _) => return serde_json::json!(["movie", tmdb]).to_string(),
            (Kind::Show, _, _) => return serde_json::json!(["show", tmdb]).to_string(),
            (Kind::Episode, Some(season), Some(episode)) => {
                return serde_json::json!(["episode", tmdb, season, episode]).to_string()
            }
            _ => {}
        }
    }
    serde_json::json!([
        "source",
        reference.owner.server_id,
        reference.owner.profile_id,
        reference.kind,
        reference.id
    ])
    .to_string()
}

fn section_row(section: Section, request: &Request, visible: &mut HashSet<Reference>) -> Row {
    let mut indexes = HashMap::new();
    let mut groups: Vec<Group> = Vec::new();
    let mut seen = HashSet::new();
    for source in &request.sources {
        for item in source.rows.get(&section).into_iter().flatten() {
            let reference = Reference {
                owner: source.owner.clone(),
                kind: item.kind,
                id: item.id.clone(),
            };
            if !seen.insert(reference.clone()) {
                continue;
            }
            // The server also includes next-up and short starts in this row.
            if section == Section::Resume && item.progress.is_some_and(|p| p.watched) {
                continue;
            }
            let key = grouping_key(&reference, item);
            let index = *indexes.entry(key.clone()).or_insert_with(|| {
                groups.push(Group {
                    selected: request
                        .selections
                        .get(&key)
                        .cloned()
                        .or_else(|| Some(reference.clone())),
                    key,
                    variants: Vec::new(),
                });
                groups.len() - 1
            });
            visible.insert(reference.clone());
            groups[index].variants.push(Variant {
                reference,
                watchlist: section == Section::Saved || item.watchlist,
                progress: item.progress,
            });
        }
    }
    for group in &mut groups {
        if let Some(selected) = &group.selected {
            if !group
                .variants
                .iter()
                .any(|variant| &variant.reference == selected)
            {
                group.selected = None;
            }
        }
    }
    Row { section, groups }
}

fn assemble(mut request: Request) -> Result<Batch, &'static str> {
    if request.version != VERSION {
        return Err("unsupported_version");
    }
    request.query = request.query.trim().chars().take(200).collect();
    if matches!(request.mode, Mode::Search) && request.query.is_empty() {
        request.mode = Mode::Home;
    }
    let mut servers = HashSet::new();
    for source in &request.sources {
        if !opaque(&source.owner.server_id)
            || !opaque(&source.owner.profile_id)
            || !opaque(&source.owner.session)
            || !servers.insert(&source.owner.server_id)
        {
            return Err("invalid_owner");
        }
        for item in source.rows.values().flatten() {
            let reference = Reference {
                owner: source.owner.clone(),
                kind: item.kind,
                id: item.id.clone(),
            };
            if !reference.valid()
                || item.tmdb_id.as_deref().is_some_and(|id| !numeric(id))
                || item
                    .progress
                    .is_some_and(|p| p.pos < 0.0 || p.duration < 0.0)
            {
                return Err("invalid_item");
            }
        }
    }
    if request
        .selections
        .values()
        .any(|reference| !reference.valid())
    {
        return Err("invalid_selection");
    }
    let sections: &[Section] = match request.mode {
        Mode::Home => &[
            Section::Resume,
            Section::Recent,
            Section::Movies,
            Section::Shows,
        ],
        Mode::Resume => &[Section::Resume],
        Mode::Search => &[Section::Results],
        Mode::Watchlist => &[Section::Saved],
    };
    let mut visible = HashSet::new();
    let rows = sections
        .iter()
        .map(|&section| section_row(section, &request, &mut visible))
        .collect();
    if let Some(action) = &request.action {
        if !action.reference.valid() || action.reference.kind == Kind::Show {
            return Err("invalid_action");
        }
        if !visible.contains(&action.reference) {
            return Err("stale_action");
        }
    }
    Ok(Batch {
        version: VERSION,
        generation: request.generation,
        mode: request.mode,
        query: request.query,
        rows,
        action: request.action,
    })
}

/// Pure batch entry point shared by native, Wasm and JNI adapters.
/// The generation is echoed for the caller to compare with its current view
/// before using any references. Errors carry only a stable code.
pub fn batch_json(input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "malformed_request")
        .and_then(assemble);
    match result {
        Ok(batch) => serde_json::to_string(&batch).unwrap_or_else(|_| error_json("invalid_output")),
        Err(error) => error_json(error),
    }
}

pub fn dispatch_json(input: &str) -> String {
    let Ok(data) = serde_json::from_str::<serde_json::Value>(input) else {
        return error_json("malformed_request");
    };
    if data.get("op").is_none() {
        return batch_json(input);
    }
    match client_ops::dispatch(data) {
        Ok(result) => result.to_string(),
        Err(error) => error_json(error),
    }
}

fn error_json(code: &str) -> String {
    serde_json::json!({ "error": code }).to_string()
}

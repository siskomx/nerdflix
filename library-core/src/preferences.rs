use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use url::Url;

/// Stable IDs shared by the clients. Home and More are fixed controls.
pub const SECTIONS: &[(&str, &str)] = &[
    ("movies", "Movies"),
    ("shows", "Series"),
    ("tv", "Live TV"),
    ("libraries", "My Library"),
    ("browser", "Browser"),
    ("music", "Music"),
    ("web", "Web"),
    ("youtube", "YouTube"),
    ("radio", "Radio"),
    ("podcasts", "Podcasts"),
    ("playlists", "Playlists"),
];

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Navigation {
    pub pinned: Vec<String>,
    pub start: String,
}

impl Navigation {
    pub fn valid(&self) -> bool {
        let known = |id: &str| SECTIONS.iter().any(|(key, _)| *key == id);
        let mut seen = HashSet::new();
        (self.start == "home" || known(&self.start))
            && self.pinned.iter().all(|id| known(id) && seen.insert(id))
    }
}

#[test]
fn navigation_only_accepts_unique_known_shortcuts() {
    let mut nav = Navigation {
        pinned: vec![],
        start: "tv".into(),
    };
    assert!(nav.valid());
    nav.pinned.push("browser".into());
    assert!(nav.valid());
    nav.pinned.push("browser".into());
    assert!(!nav.valid());
    nav.pinned.clear();
    nav.start = "settings".into();
    assert!(!nav.valid());
}

pub fn language_code(code: &str) -> bool {
    code.len() == 2 && code.bytes().all(|byte| byte.is_ascii_lowercase())
}

pub fn content_languages(codes: Vec<String>) -> Option<Vec<String>> {
    if codes.len() > 8 || codes.iter().any(|code| !language_code(code)) {
        return None;
    }
    let mut seen = HashSet::new();
    Some(
        codes
            .into_iter()
            .filter(|code| seen.insert(code.clone()))
            .collect(),
    )
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    Default,
    Oled,
    Light,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Look {
    pub theme: Theme,
    pub accent: String,
    pub autoskip: bool,
}

#[derive(Deserialize)]
pub struct LookPatch {
    pub theme: Option<Theme>,
    pub accent: Option<String>,
    pub autoskip: Option<bool>,
}

pub fn accent_ok(value: &str) -> bool {
    value.is_empty()
        || value.strip_prefix('#').is_some_and(|digits| {
            digits.len() == 6 && digits.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
}

impl Look {
    pub fn apply(&mut self, patch: LookPatch) -> Option<()> {
        if patch
            .accent
            .as_deref()
            .is_some_and(|accent| !accent_ok(accent))
        {
            return None;
        }
        if let Some(theme) = patch.theme {
            self.theme = theme;
        }
        if let Some(accent) = patch.accent {
            self.accent = accent;
        }
        if let Some(autoskip) = patch.autoskip {
            self.autoskip = autoskip;
        }
        Some(())
    }
}

#[derive(Deserialize, Serialize)]
pub struct Bookmark {
    pub t: String,
    pub u: String,
}

impl Bookmark {
    pub fn valid(&self) -> bool {
        self.t.encode_utf16().count() <= 200 && browser_address(&self.u).is_some()
    }
}

pub fn browser_address(input: &str) -> Option<Url> {
    if input.encode_utf16().count() > 2_000 || input.chars().any(char::is_control) {
        return None;
    }
    let (scheme, _) = input.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let url = Url::parse(input).ok()?;
    (url.has_host() && url.username().is_empty() && url.password().is_none()).then_some(url)
}

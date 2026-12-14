use std::collections::HashSet;

const LANGUAGE_NAMES: &[(&str, &str)] = &[
    ("ar", "arabic"),
    ("de", "german"),
    ("en", "english"),
    ("es", "spanish"),
    ("fr", "french"),
    ("hi", "hindi"),
    ("it", "italian"),
    ("ja", "japanese"),
    ("ko", "korean"),
    ("nl", "dutch"),
    ("pl", "polish"),
    ("pt", "portuguese"),
    ("ru", "russian"),
    ("tr", "turkish"),
    ("uk", "ukrainian"),
    ("zh", "chinese"),
];

pub fn language_key(raw: &str) -> String {
    let raw = raw.trim().to_lowercase();
    let simple = raw.split_once('-').map_or(raw.as_str(), |(code, _)| code);
    if crate::preferences::language_code(simple) {
        return simple.to_owned();
    }
    LANGUAGE_NAMES
        .iter()
        .find(|(_, name)| *name == raw)
        .map_or(raw.clone(), |(code, _)| (*code).to_owned())
}

pub fn country_key(raw: &str) -> String {
    let key = raw.trim().chars().take(16).collect::<String>();
    if key.len() == 2 {
        key.to_ascii_uppercase()
    } else {
        key
    }
}

/// Prefer the requested mirror, then retain the provider's order.
pub fn mirror_order(count: usize, requested: usize) -> impl Iterator<Item = usize> {
    (requested < count)
        .then_some(requested)
        .into_iter()
        .chain((0..count).filter(move |&index| index != requested))
}

/// Select one rendition per known language while retaining the selected stream.
pub fn audio_renditions<'a>(
    tracks: impl IntoIterator<Item = (i64, Option<&'a str>)>,
    selected: Option<i64>,
) -> Vec<i64> {
    let mut seen = HashSet::new();
    tracks
        .into_iter()
        .filter_map(|(index, lang)| {
            (Some(index) == selected
                || lang
                    .filter(|s| !s.is_empty())
                    .is_none_or(|lang| seen.insert(lang)))
            .then_some(index)
        })
        .collect()
}

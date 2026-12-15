use std::collections::{HashMap, HashSet};
use std::hash::Hash;

use serde::Deserialize;
use serde_json::{json, Value};

const HISTORY_LIMIT: usize = 20;

pub fn categories(group: &str) -> impl Iterator<Item = &str> {
    group
        .split(';')
        .map(str::trim)
        .filter(|name| !name.is_empty() && !name.eq_ignore_ascii_case("undefined"))
}

pub fn category_matches(group: &str, category: &str) -> bool {
    categories(group).any(|name| name == category)
}

pub fn is_radio(group: &str) -> bool {
    categories(group).any(|name| {
        name.get(..5)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("radio"))
    })
}

pub fn recent_visible<T: Clone + Eq + Hash>(visible: &[T], recent: &[T]) -> Vec<T> {
    let visible: HashSet<_> = visible.iter().collect();
    let mut seen = HashSet::new();
    recent
        .iter()
        .filter(|id| visible.contains(id) && seen.insert(*id))
        .take(HISTORY_LIMIT)
        .cloned()
        .collect()
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum HistoryRequest {
    Push { local: Vec<i32>, current: i32 },
    Candidates { server: Vec<i32>, local: Vec<i32> },
}

pub fn history(request: HistoryRequest) -> Value {
    let (mut ids, limit) = match request {
        HistoryRequest::Push { mut local, current } => {
            local.insert(0, current);
            (local, HISTORY_LIMIT)
        }
        HistoryRequest::Candidates { mut server, local } => {
            server.extend(local);
            (server, HISTORY_LIMIT * 2)
        }
    };
    let mut seen = HashSet::new();
    ids.retain(|id| *id > 0 && seen.insert(*id));
    ids.truncate(limit);
    json!(ids)
}

#[derive(Deserialize)]
pub struct Channel {
    /// Positive for live channels. The guide uses negative IDs for library channels.
    id: i32,
    #[serde(default)]
    number: i32,
    #[serde(default)]
    label: String,
    group: Option<String>,
}

impl Channel {
    fn group(&self) -> &str {
        self.group.as_deref().unwrap_or_default()
    }

    fn favourite(&self, favourites: &HashSet<String>) -> bool {
        let prefix = if self.id < 0 { 't' } else { 'l' };
        favourites.contains(&format!("{prefix}{}", self.id.unsigned_abs()))
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ChannelRequest {
    Categories {
        channels: Vec<Channel>,
        #[serde(default)]
        facets: Vec<String>,
    },
    View {
        channels: Vec<Channel>,
        favourites: HashSet<String>,
        recent: Vec<i32>,
        category: String,
        current: Option<i32>,
    },
    Zap {
        channels: Vec<Channel>,
        favourites: HashSet<String>,
        mode: String,
        current: i32,
    },
    Number {
        channels: Vec<Channel>,
        typed: String,
        current: Option<i32>,
        previous: Vec<i32>,
    },
}

fn ranked_categories(channels: &[Channel], facets: &[String]) -> Vec<String> {
    let mut counts = HashMap::new();
    for group in facets {
        for category in categories(group) {
            counts.entry(category).or_insert(0);
        }
    }
    for channel in channels {
        let unique: HashSet<_> = categories(channel.group()).collect();
        for category in unique {
            *counts.entry(category).or_insert(0) += 1;
        }
    }
    let mut groups: Vec<_> = counts.into_iter().collect();
    groups
        .sort_unstable_by(|(a, count_a), (b, count_b)| count_b.cmp(count_a).then_with(|| a.cmp(b)));
    groups
        .into_iter()
        .map(|(name, _)| name.to_owned())
        .collect()
}

fn visible_channels(
    channels: &[Channel],
    favourites: &HashSet<String>,
    recent: &[i32],
    category: &str,
) -> Vec<i32> {
    if category == "Recent" {
        let visible: Vec<_> = channels.iter().filter(|c| c.id > 0).map(|c| c.id).collect();
        return recent_visible(&visible, recent);
    }
    channels
        .iter()
        .filter(|channel| match category {
            "All" => true,
            "Live TV" => channel.id > 0,
            "My channels" => channel.id < 0,
            "Favourites" => channel.favourite(favourites),
            group => category_matches(channel.group(), group),
        })
        .map(|channel| channel.id)
        .collect()
}

pub fn channels(request: ChannelRequest) -> Value {
    match request {
        ChannelRequest::Categories { channels, facets } => {
            json!(ranked_categories(&channels, &facets))
        }
        ChannelRequest::View {
            channels,
            favourites,
            recent,
            category,
            current,
        } => {
            let visible = visible_channels(&channels, &favourites, &recent, &category);
            let selected = current
                .filter(|id| visible.contains(id))
                .or_else(|| visible.first().copied());
            json!({"visible": visible, "selected": selected})
        }
        ChannelRequest::Zap {
            channels,
            favourites,
            mode,
            current,
        } => {
            let mut modes = vec!["All".to_owned()];
            if channels
                .iter()
                .any(|channel| channel.favourite(&favourites))
            {
                modes.push("Favourites".to_owned());
            }
            for group in ranked_categories(&channels, &[]) {
                if !modes.contains(&group) {
                    modes.push(group);
                }
            }
            let next_mode = modes
                .iter()
                .position(|name| name == &mode)
                .map_or(0, |index| (index + 1) % modes.len());
            let mut pool: Vec<_> = channels
                .iter()
                .filter(|channel| {
                    channel.id == current
                        || match mode.as_str() {
                            "All" => true,
                            "Favourites" => channel.favourite(&favourites),
                            group => category_matches(channel.group(), group),
                        }
                })
                .map(|channel| channel.id)
                .collect();
            if pool.len() < 2 {
                pool = channels.iter().map(|channel| channel.id).collect();
            }
            let neighbours = pool
                .iter()
                .position(|id| *id == current)
                .filter(|_| pool.len() > 1);
            let previous = neighbours.map(|i| pool[(i + pool.len() - 1) % pool.len()]);
            let next = neighbours.map(|i| pool[(i + 1) % pool.len()]);
            json!({"previous": previous, "next": next, "next_mode": modes[next_mode]})
        }
        ChannelRequest::Number {
            channels,
            typed,
            current,
            previous,
        } => {
            let target = if typed == "0" {
                let visible: Vec<_> = channels.iter().map(|c| c.id).collect();
                recent_visible(&visible, &previous)
                    .into_iter()
                    .find(|id| Some(*id) != current)
            } else if !typed.is_empty() && typed.bytes().all(|c| c.is_ascii_digit()) {
                let number = typed.parse::<i32>().ok();
                channels
                    .iter()
                    .find(|channel| {
                        Some(channel.number) == number
                            || channel
                                .label
                                .bytes()
                                .filter(u8::is_ascii_digit)
                                .eq(typed.bytes())
                    })
                    .map(|channel| channel.id)
            } else {
                None
            };
            json!(target)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(value: Value) -> Value {
        channels(serde_json::from_value(value).unwrap())
    }

    #[test]
    fn categories_are_trimmed_deduplicated_and_matched_as_tokens() {
        let list = json!([
            {"id": 1, "group": "News; Sports; News ; Undefined"},
            {"id": 2, "group": "International;Sports"},
            {"id": 3, "group": "Sports talk"},
        ]);
        assert_eq!(
            request(json!({"op":"categories","channels":list,"facets":["Movies","undefined"]})),
            json!(["Sports", "International", "News", "Sports talk", "Movies"])
        );
        assert_eq!(
            request(json!({"op":"view","channels":list,"category":"Sports",
            "favourites":[],"recent":[],"current":2})),
            json!({"visible":[1,2],"selected":2})
        );
        assert!(is_radio("Local; Radio Jazz"));
        assert!(!is_radio("Local; Internet radio"));
    }

    #[test]
    fn zapping_keeps_current_and_falls_back_when_a_category_has_only_current() {
        let list = json!([
            {"id": 1, "group": "News; Sports"},
            {"id": 2, "group": "Movies"},
            {"id": 3, "group": "Sports;Culture"},
        ]);
        assert_eq!(
            request(json!({"op":"zap","channels":list,"mode":"Sports",
            "favourites":[],"current":2})),
            json!({"previous":1,"next":3,"next_mode":"Culture"})
        );
        assert_eq!(
            request(json!({"op":"zap","channels":list,"mode":"Movies",
            "favourites":[],"current":2})),
            json!({"previous":1,"next":3,"next_mode":"News"})
        );
        assert_eq!(
            request(json!({"op":"zap","channels":list,"mode":"All",
            "favourites":["l3"],"current":1})),
            json!({"previous":3,"next":2,"next_mode":"Favourites"})
        );
        assert_eq!(
            request(json!({"op":"zap","channels":list,"mode":"Favourites",
            "favourites":["l3"],"current":2})),
            json!({"previous":3,"next":3,"next_mode":"Sports"})
        );
    }

    #[test]
    fn history_filters_unavailable_entries_and_keeps_a_previous_visible_channel() {
        assert_eq!(
            history(HistoryRequest::Push {
                local: vec![4, 7, 7, -1],
                current: 7
            }),
            json!([7, 4])
        );
        let candidates = history(HistoryRequest::Candidates {
            server: vec![99, 3],
            local: vec![2, 3],
        });
        let list = json!([{"id": 1}, {"id": 2}, {"id": 3}]);
        assert_eq!(
            request(json!({"op":"view","channels":list,"category":"Recent",
            "favourites":[],"recent":candidates,"current":null})),
            json!({"visible":[3,2],"selected":3})
        );
        assert_eq!(
            request(
                json!({"op":"number","channels":list,"typed":"0","current":3,
            "previous":candidates})
            ),
            json!(2)
        );
    }

    #[test]
    fn remote_digits_match_numbers_and_dotted_labels() {
        let list = json!([{"id": 1, "number": 2, "label": "2.1"}, {"id": 2, "number": 241}]);
        assert_eq!(
            request(json!({"op":"number","channels":list,"typed":"241","previous":[]})),
            json!(2)
        );
        assert_eq!(
            request(json!({"op":"number","channels":list,"typed":"21","previous":[]})),
            json!(1)
        );
        assert_eq!(
            request(json!({"op":"number","channels":list,"typed":"0241","previous":[]})),
            json!(2)
        );
        assert_eq!(
            request(json!({"op":"number","channels":list,"typed":"0","previous":[]})),
            Value::Null
        );
        assert_eq!(
            request(json!({"op":"number","channels":list,"typed":"999","previous":[]})),
            Value::Null
        );
    }
}

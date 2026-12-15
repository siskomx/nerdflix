//! Actions shared by clients of the standalone and embedded servers.
use serde_json::{Value, json};

/// Consume the server's profile-specific progress rather than applying a second resume threshold.
pub fn title_presentation(item: &Value) -> Value {
    let progress = &item["progress"];
    let watched = progress["watched"] == true;
    let next = item["nextUp"] == true;
    let resume = !watched && !next && progress["resumable"] == true;
    let action = if next {
        "next"
    } else if resume {
        "resume"
    } else if item["type"] == "movie" {
        "details"
    } else {
        "play"
    };
    let mut result = json!({ "action": action });
    if resume {
        let position = progress["pos"].as_f64().unwrap_or_default().max(0.0);
        let duration = progress["duration"]
            .as_f64()
            .filter(|d| *d > 0.0)
            .or_else(|| item["duration"].as_f64());
        if let Some(duration) = duration.filter(|d| *d > position) {
            result["remainingMinutes"] = json!(((duration - position) / 60.0).ceil() as u32);
            result["progressPercent"] =
                json!((100.0 * position / duration).round().clamp(1.0, 99.0) as u8);
        }
    } else if watched && !next {
        result["progressPercent"] = json!(100);
    }
    result
}

/// Choose the main series action from visible episodes in season/episode order.
/// Earlier gaps do not displace the viewer's furthest progress.
pub fn series_target(seasons: &[Value]) -> Option<Value> {
    let episodes: Vec<_> = seasons
        .iter()
        .filter_map(|season| season["episodes"].as_array())
        .flatten()
        .collect();
    let first = *episodes.first()?;
    let touched = episodes
        .iter()
        .rposition(|ep| ep["progress"]["watched"] == true || ep["progress"]["resumable"] == true);
    let (episode, action) = match touched {
        None => (first, "play"),
        Some(i) if episodes[i]["progress"]["watched"] != true => (episodes[i], "resume"),
        Some(i) => match episodes.get(i + 1) {
            Some(next) => (*next, "next"),
            None => (first, "replay"),
        },
    };
    Some(json!({"id": episode["id"].as_i64()?, "action": action}))
}

/// All three lists must already have been scoped to the same profile and server.
/// Prefer a new movie with artwork outside Continue Watching. Keep stable catalog order on ties.
pub fn spotlight_id(recent: &[Value], movies: &[Value], continuing: &[Value]) -> Option<i64> {
    let continued: std::collections::HashSet<_> =
        continuing.iter().filter_map(|v| v["id"].as_i64()).collect();
    recent
        .iter()
        .chain(movies)
        .filter_map(|v| {
            let id = v["id"].as_i64()?;
            let art = |key: &str| v[key].as_str().is_some_and(|s| !s.trim().is_empty());
            let rank = (
                continued.contains(&id),
                v["progress"]["watched"] == true,
                !art("backdrop"),
                v["type"] != "movie",
                !art("poster"),
            );
            Some((rank, id))
        })
        .min_by_key(|(rank, _)| *rank)
        .map(|(_, id)| id)
}

pub fn valid_pair_code(code: &str) -> bool {
    code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit())
}

/// Active jobs must be cancelled before their history entry can be removed.
pub fn recording_action(status: &str) -> &'static str {
    match status {
        "scheduled" | "recording" => "cancel",
        _ => "remove",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn series_progress_crosses_seasons_and_replays_after_finale() {
        assert_eq!(series_target(&[]), None);
        let mut seasons = vec![
            json!({"episodes":[{"id":4},{"id":5}]}),
            json!({"episodes":[{"id":7}]}),
        ];
        assert_eq!(
            series_target(&seasons),
            Some(json!({"id":4, "action":"play"}))
        );
        seasons[0]["episodes"][1]["progress"] = json!({"watched":true});
        assert_eq!(
            series_target(&seasons),
            Some(json!({"id":7, "action":"next"}))
        );
        seasons[1]["episodes"][0]["progress"] = json!({"resumable":true});
        assert_eq!(
            series_target(&seasons),
            Some(json!({"id":7, "action":"resume"}))
        );
        seasons[1]["episodes"][0]["progress"] = json!({"watched":true});
        assert_eq!(
            series_target(&seasons),
            Some(json!({"id":4, "action":"replay"}))
        );
    }

    #[test]
    fn resume_precedence_and_unknown_durations() {
        let mut item =
            json!({"type":"movie","progress":{"pos":61,"duration":122,"resumable":true}});
        assert_eq!(
            title_presentation(&item),
            json!({"action":"resume","progressPercent":50,"remainingMinutes":2})
        );
        item["progress"]["duration"] = json!(0);
        assert_eq!(title_presentation(&item), json!({"action":"resume"}));
        item["progress"]["watched"] = json!(true);
        assert_eq!(
            title_presentation(&item),
            json!({"action":"details","progressPercent":100})
        );
        item["nextUp"] = json!(true);
        assert_eq!(title_presentation(&item), json!({"action":"next"}));
    }

    #[test]
    fn spotlight_avoids_the_continue_row_without_losing_small_libraries() {
        let movies = [
            json!({"id":1,"backdrop":"one"}),
            json!({"id":2}),
            json!({"id":3,"backdrop":"three"}),
        ];
        assert_eq!(spotlight_id(&[], &movies, &movies[..1]), Some(3));
        assert_eq!(spotlight_id(&movies[..1], &[], &movies[..1]), Some(1));
        assert_eq!(spotlight_id(&[], &[], &movies), None);
    }

    #[test]
    fn pair_codes_keep_leading_zeroes() {
        assert!(valid_pair_code("001234"));
        for invalid in ["", "12345", "1234567", "12a456", "12 456"] {
            assert!(!valid_pair_code(invalid));
        }
    }

    #[test]
    fn only_active_recordings_can_be_cancelled() {
        for status in ["scheduled", "recording"] {
            assert_eq!(recording_action(status), "cancel");
        }
        for status in ["failed", "cancelled", "done"] {
            assert_eq!(recording_action(status), "remove");
        }
    }
}

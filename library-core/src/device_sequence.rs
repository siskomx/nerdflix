use serde::{Deserialize, Serialize};

use crate::MediaKind;

#[derive(Deserialize)]
pub(crate) struct DeviceItem {
    id: String,
    kind: MediaKind,
    series: Option<String>,
}

#[derive(Default, Serialize)]
pub(crate) struct DeviceSequence<'a> {
    previous: Option<&'a str>,
    next: Option<&'a str>,
    autoplay: Option<&'a str>,
}

pub(crate) fn device_sequence<'a>(visible: &'a [DeviceItem], current: &str) -> DeviceSequence<'a> {
    let Some(index) = visible.iter().position(|item| item.id == current) else {
        return DeviceSequence::default();
    };
    let item = &visible[index];
    let same_sequence =
        |other: &&DeviceItem| other.kind == item.kind && other.series == item.series;
    let previous = visible[..index]
        .iter()
        .rev()
        .find(same_sequence)
        .map(|other| other.id.as_str());
    let next = visible[index + 1..]
        .iter()
        .find(same_sequence)
        .map(|other| other.id.as_str());
    DeviceSequence {
        previous,
        next,
        autoplay: if item.kind == MediaKind::Photo {
            None
        } else {
            next
        },
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn sequence_follows_visible_kind_and_series_without_wrapping() {
        let visible: Vec<DeviceItem> = serde_json::from_value(json!([
            {"id":"e1", "kind":"video", "series":"One"},
            {"id":"e2", "kind":"video", "series":"Two"},
            {"id":"p1", "kind":"photo"},
            {"id":"e3", "kind":"video", "series":"One"},
            {"id":"p2", "kind":"photo"}
        ]))
        .unwrap();

        let episode = device_sequence(&visible, "e1");
        assert_eq!(
            (episode.previous, episode.next, episode.autoplay),
            (None, Some("e3"), Some("e3"))
        );
        let last = device_sequence(&visible, "e3");
        assert_eq!(
            (last.previous, last.next, last.autoplay),
            (Some("e1"), None, None)
        );
        let photo = device_sequence(&visible, "p1");
        assert_eq!(
            (photo.previous, photo.next, photo.autoplay),
            (None, Some("p2"), None)
        );
        let removed = device_sequence(&visible, "removed");
        assert_eq!(
            (removed.previous, removed.next, removed.autoplay),
            (None, None, None)
        );
    }
}

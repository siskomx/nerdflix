//! Reading what other programs print. Kept apart so it can be tested without a device.

use serde_json::{Value, json};

/// Splits one line of `nmcli --terse`, where `\:` is a colon inside a value.
pub fn terse(line: &str) -> Vec<String> {
    let (mut fields, mut chars) = (vec![String::new()], line.chars());
    while let Some(c) = chars.next() {
        match c {
            '\\' => fields.last_mut().unwrap().extend(chars.next()),
            ':' => fields.push(String::new()),
            c => fields.last_mut().unwrap().push(c),
        }
    }
    fields
}

/// `IN-USE,SIGNAL,SECURITY,SSID` lines as one entry per network, strongest first and the connected one on top.
pub fn networks(text: &str, saved: &[String]) -> Vec<Value> {
    let mut found: Vec<(bool, i64, bool, String)> = Vec::new();
    for line in text.lines() {
        let fields = terse(line);
        let [used, signal, security, name] = &fields[..] else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let (used, signal) = (used == "*", signal.parse().unwrap_or(0));
        let open = security.is_empty() || security == "--";
        match found.iter_mut().find(|entry| entry.3 == *name) {
            Some(entry) => {
                entry.0 |= used;
                entry.1 = entry.1.max(signal);
            }
            None => found.push((used, signal, open, name.clone())),
        }
    }
    found.sort_by_key(|entry| (!entry.0, -entry.1));
    found
        .into_iter()
        .map(|(on, signal, open, name)| {
            json!({ "on": on, "signal": signal, "open": open, "saved": saved.contains(&name), "name": name })
        })
        .collect()
}

/// `Volume: 0.40 [MUTED]`
pub fn volume(text: &str) -> Option<(i64, bool)> {
    let level: f64 = text.split_whitespace().nth(1)?.parse().ok()?;
    Some(((level * 100.0).round() as i64, text.contains("[MUTED]")))
}

/// Speakers and headphones from `pw-dump`, with the one in use marked.
pub fn outputs(dump: &Value) -> Vec<Value> {
    let objects = dump.as_array().map(Vec::as_slice).unwrap_or_default();
    let current = objects
        .iter()
        .flat_map(|object| object["metadata"].as_array().into_iter().flatten())
        .find(|entry| entry["key"] == "default.audio.sink")
        .map(|entry| entry["value"]["name"].clone());
    objects
        .iter()
        .filter(|object| object["info"]["props"]["media.class"] == "Audio/Sink")
        .map(|object| {
            let props = &object["info"]["props"];
            let name = ["node.description", "node.nick", "node.name"]
                .iter()
                .find_map(|key| props[*key].as_str())
                .unwrap_or("Speaker");
            json!({ "id": object["id"], "name": name, "on": current.as_ref() == Some(&props["node.name"]) })
        })
        .collect()
}

/// `Device <address> Name` lines from bluetoothctl.
pub fn bluetooth(text: &str) -> Vec<(String, String)> {
    text.lines()
        .filter_map(|line| {
            let mut words = line.trim().splitn(3, ' ');
            let (word, address, name) = (words.next()?, words.next()?, words.next()?);
            // Without a name, bluetoothctl repeats the address with dashes. Nobody can recognise those.
            (word == "Device" && address_ok(address) && name.replace('-', ":") != address)
                .then(|| (address.to_owned(), name.to_owned()))
        })
        .collect()
}

pub fn address_ok(address: &str) -> bool {
    address.len() == 17
        && address.split(':').count() == 6
        && address
            .split(':')
            .all(|part| part.len() == 2 && part.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Where a partition is open. The same drive also shows inside the media folder.
fn folders(part: &Value) -> impl Iterator<Item = &str> {
    part["mountpoints"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

/// Partitions worth showing from `lsblk --json --bytes`: on a removable drive, with a file system people store files on.
pub fn drives(tree: &Value) -> Vec<Value> {
    let mut found = Vec::new();
    for disk in tree["blockdevices"].as_array().into_iter().flatten() {
        let parts = disk["children"]
            .as_array()
            .cloned()
            .unwrap_or_else(|| vec![disk.clone()]);
        // The stick the system itself runs from is not a drive to open or eject.
        let system = parts.iter().any(|part| {
            folders(part).any(|folder| folder == "/" || folder.starts_with("/boot"))
                || part["label"] == "nerdflix"
        });
        let outside = disk["rm"] == true || disk["hotplug"] == true || disk["tran"] == "usb";
        if system || !outside {
            continue;
        }
        for part in parts {
            let kind = part["fstype"].as_str().unwrap_or_default();
            if ![
                "vfat", "exfat", "ntfs", "ext4", "ext3", "ext2", "btrfs", "xfs", "iso9660", "udf",
            ]
            .contains(&kind)
            {
                continue;
            }
            let name = [&part["label"], &disk["model"]]
                .into_iter()
                .find_map(|value| {
                    value
                        .as_str()
                        .map(str::trim)
                        .filter(|name| !name.is_empty())
                })
                .unwrap_or("USB drive");
            found.push(json!({ "device": part["path"], "disk": disk["path"], "name": name, "size": part["size"], "folder": folders(&part).find(|folder| folder.starts_with("/media/")) }));
        }
    }
    found
}

/// How to turn the picture so it stays upright, from what `monitor-sensor` prints.
pub fn turned(line: &str) -> Option<&'static str> {
    if !line.contains("orientation") {
        return None;
    }
    [
        ("bottom-up", "180"),
        ("right-up", "270"),
        ("left-up", "90"),
        ("normal", "normal"),
    ]
    .into_iter()
    .find_map(|(word, turn)| line.contains(word).then_some(turn))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wifi_names_keep_colons_and_merge_access_points() {
        let text = "*:40:WPA2:Home\\: 5G\n :80:WPA2:Home\\: 5G\n :90::Cafe\n :70:WPA1 WPA2:Back\\\\slash\n :99:WPA2:\n";
        let list = networks(text, &["Home: 5G".into()]);
        assert_eq!(list.len(), 3);
        assert_eq!(
            list[0],
            json!({ "on": true, "signal": 80, "open": false, "saved": true, "name": "Home: 5G" })
        );
        assert_eq!(list[1]["name"], "Cafe");
        assert_eq!(list[1]["open"], true);
        assert_eq!(list[2]["name"], "Back\\slash");
    }

    #[test]
    fn volume_and_mute() {
        assert_eq!(volume("Volume: 0.40\n"), Some((40, false)));
        assert_eq!(volume("Volume: 1.00 [MUTED]"), Some((100, true)));
        assert_eq!(volume(""), None);
    }

    #[test]
    fn sound_outputs_mark_the_one_in_use() {
        let dump = json!([
            { "id": 5, "info": { "props": { "media.class": "Audio/Sink", "node.name": "hdmi", "node.description": "TV" } } },
            { "id": 6, "info": { "props": { "media.class": "Audio/Sink", "node.name": "pci", "node.nick": "Laptop" } } },
            { "id": 7, "info": { "props": { "media.class": "Audio/Source", "node.name": "mic" } } },
            { "id": 8, "metadata": [{ "key": "default.audio.sink", "value": { "name": "pci" } }] }
        ]);
        assert_eq!(
            outputs(&dump),
            [
                json!({ "id": 5, "name": "TV", "on": false }),
                json!({ "id": 6, "name": "Laptop", "on": true })
            ]
        );
    }

    #[test]
    fn bluetooth_skips_nameless_devices() {
        let (one, two) = (["0A"; 6].join(":"), ["0B"; 6].join(":"));
        let text = format!(
            "Device {one} Kitchen speaker\nDevice {two} {}\nnoise\n",
            two.replace(':', "-")
        );
        assert_eq!(bluetooth(&text), [(one, "Kitchen speaker".to_owned())]);
        assert!(!address_ok(&["0A"; 5].join(":")));
        assert!(!address_ok("--help:::::x:12:3"));
    }

    #[test]
    fn drives_leave_out_the_system_stick() {
        let tree = json!({ "blockdevices": [
            { "path": "/dev/sda", "tran": "usb", "rm": true, "children": [
                { "path": "/dev/sda1", "fstype": "vfat", "label": "NERDFLIXEFI", "mountpoints": [null] },
                { "path": "/dev/sda2", "fstype": "ext4", "label": "nerdflix", "mountpoints": ["/"] }] },
            { "path": "/dev/sdb", "tran": "usb", "rm": true, "model": "Stick ", "children": [
                { "path": "/dev/sdb1", "fstype": "exfat", "label": null, "size": 9, "mountpoints": ["/srv/media/Drives/x", "/media/x"] },
                { "path": "/dev/sdb2", "fstype": "swap" }] },
            { "path": "/dev/nvme0n1", "tran": "nvme", "rm": false, "children": [{ "path": "/dev/nvme0n1p3", "fstype": "ntfs" }] }
        ] });
        let list = drives(&tree);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["name"], "Stick");
        assert_eq!(list[0]["folder"], "/media/x");
    }

    #[test]
    fn sensor_lines() {
        assert_eq!(
            turned("    Accelerometer orientation changed: right-up"),
            Some("270")
        );
        assert_eq!(
            turned("=== Has accelerometer (orientation: normal)"),
            Some("normal")
        );
        assert_eq!(turned("    Light changed: 12"), None);
    }
}

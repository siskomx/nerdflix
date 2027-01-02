//! Choices that belong to the screen, kept in the kiosk user's home folder.

use std::path::PathBuf;

use serde_json::{Value, json};

use crate::run::Result;

pub fn path() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap_or_else(|| "/var/lib/nerdflix-kiosk".into()))
        .join("device.json")
}

/// idle: minutes until the screen switches off, 0 for never. turn: auto, normal, 90, 180 or 270. warm: softer colours in
/// the evening. show: which screen to use when a TV is plugged in, own, tv or both.
pub fn load() -> Value {
    let mut config = json!({ "idle": 10, "turn": "auto", "scale": 1.0, "keyboard": "us", "ready": false, "warm": false, "show": "own" });
    if let Some(Value::Object(saved)) = std::fs::read(path())
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
    {
        for (key, value) in saved {
            if config.get(&key).is_some() {
                config[key] = value;
            }
        }
    }
    config
}

pub fn set(key: &str, value: Value) -> Result<()> {
    let mut config = load();
    config[key] = value;
    // Whole or not at all, so a power cut cannot leave half a file.
    let (path, part) = (path(), path().with_extension("part"));
    std::fs::write(&part, config.to_string())
        .and_then(|()| std::fs::rename(&part, &path))
        .map_err(|error| format!("could not save: {error}"))
}

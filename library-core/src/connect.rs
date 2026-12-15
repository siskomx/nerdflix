//! Short-lived, per-profile receiver leases. Never persist links or receiver keys.
use crate::preferences::browser_address;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

const LEASE: Duration = Duration::from_secs(10);
const DELIVERY: Duration = Duration::from_secs(15);
const RECEIPT: Duration = Duration::from_secs(60);

#[derive(Default)]
pub struct Room {
    devices: HashMap<String, Device>,
    receipts: HashMap<String, (Instant, bool)>,
}

struct Device {
    seen: Instant,
    info: Value,
    pending: VecDeque<(Instant, Value)>,
}

fn number(value: &Value, max: f64) -> Option<f64> {
    value.as_f64().filter(|x| (0.0..=max).contains(x))
}

fn media(v: &Value) -> Option<Value> {
    let kind = v["kind"].as_str()?;
    if !matches!(kind, "media" | "live" | "web") {
        return None;
    }
    let id = v["id"]
        .as_i64()
        .filter(|n| (1..=i32::MAX as i64).contains(n))?;
    let start = if v["start"].is_null() {
        0.0
    } else {
        number(&v["start"], 31536000.0)?
    };
    Some(json!({"id":id,"kind":kind,"start":start}))
}

fn label(v: &Value, max: usize) -> Option<String> {
    let s = v.as_str()?.trim();
    (!s.is_empty() && !s.chars().any(char::is_control)).then(|| s.chars().take(max).collect())
}

fn state(v: &Value) -> Value {
    let mut result = json!({});
    if let Some(m) = media(&v["media"]) {
        result["media"] = m;
    }
    if let Some(title) = label(&v["title"], 200) {
        result["title"] = json!(title);
    }
    if let Some(paused) = v["paused"].as_bool() {
        result["paused"] = json!(paused);
    }
    for (field, limit) in [
        ("position", 31536000.0),
        ("duration", 31536000.0),
        ("volume", 1.0),
    ] {
        if let Some(n) = number(&v[field], limit) {
            result[field] = json!(n);
        }
    }
    for field in ["audio", "subtitles"] {
        if let Some(items) = v[field].as_array() {
            result[field] = Value::Array(
                items
                    .iter()
                    .take(64)
                    .filter_map(|t| {
                        let index = t["index"].as_i64().filter(|i| (-1..=65535).contains(i))?;
                        Some(json!({"index": index,"label":label(&t["label"],100)?}))
                    })
                    .collect(),
            );
        }
    }
    result
}

impl Room {
    pub fn retain_active(&mut self, now: Instant) -> bool {
        self.receipts
            .retain(|_, (at, _)| now.duration_since(*at) < RECEIPT);
        self.devices.retain(|_, d| {
            d.pending
                .retain(|(at, _)| now.duration_since(*at) < DELIVERY);
            now.duration_since(d.seen) < LEASE
        });
        !(self.devices.is_empty() && self.receipts.is_empty())
    }

    pub fn devices(&self) -> Value {
        let mut list: Vec<_> = self.devices.values().map(|d| &d.info).collect();
        list.sort_by_key(|d| (d["name"].as_str(), d["id"].as_str()));
        json!({"devices":list})
    }

    pub fn poll(&mut self, now: Instant, public_id: String, v: &Value) -> Option<Value> {
        let key = v["key"].as_str()?;
        if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let kind = v["kind"].as_str()?;
        if !matches!(kind, "tv" | "windows" | "web" | "mobile" | "roku") {
            return None;
        }
        let name = label(&v["name"], 48)?;
        let caps = v["capabilities"].as_array()?;
        let capabilities: Vec<_> = [
            "open", "play", "controls", "text", "tracks", "channel", "library",
        ]
        .into_iter()
        .filter(|c| caps.iter().any(|item| item.as_str() == Some(*c)))
        .collect();
        if self.devices.len() >= 32 && !self.devices.contains_key(key) {
            return None;
        }
        let d = self
            .devices
            .entry(key.to_owned())
            .or_insert_with(|| Device {
                seen: now,
                info: json!({"id":public_id}),
                pending: VecDeque::new(),
            });
        d.seen = now;
        let id = d.info["id"].clone();
        d.info = json!({"id":id,"name":name,"kind":kind,"capabilities":capabilities,"state":state(&v["state"])});
        if let (Some((_, cmd)), Some(ok)) = (d.pending.front(), v["ack"]["ok"].as_bool()) {
            if cmd["id"] == v["ack"]["id"] {
                self.receipts
                    .insert(cmd["id"].as_str()?.to_owned(), (now, ok));
                d.pending.pop_front();
            }
        }
        Some(json!({"id":id,"command":d.pending.front().map(|(_,c)| c)}))
    }

    pub fn send(&mut self, now: Instant, id: String, v: &Value) -> Result<Value, &'static str> {
        let invalid = "Invalid remote command";
        let target = v["target"].as_str().ok_or(invalid)?;
        let d = self
            .devices
            .values_mut()
            .find(|d| d.info["id"] == target)
            .ok_or("Device is offline")?;
        let action = v["action"].as_str().ok_or(invalid)?;
        let mut cmd = json!({"id":id,"action":action});
        let capability = match action {
            "open" => {
                let url = v["url"].as_str().and_then(browser_address).ok_or(invalid)?;
                cmd["url"] = json!(url.as_str());
                "open"
            }
            "text" => {
                cmd["text"] = json!(label(&v["text"], 200).ok_or(invalid)?);
                "text"
            }
            "play" => {
                if d.info["kind"] == "roku" && v["media"]["kind"] != "media" {
                    return Err("Roku supports library titles only");
                }
                cmd["media"] = media(&v["media"]).ok_or(invalid)?;
                "play"
            }
            "pause" | "resume" | "stop" => "controls",
            "seek" | "volume" => {
                cmd["value"] = json!(number(
                    &v["value"],
                    if action == "volume" { 1.0 } else { 31536000.0 }
                )
                .ok_or(invalid)?);
                "controls"
            }
            "channel" | "audio" | "subtitle" => {
                let n = v["value"].as_i64().ok_or(invalid)?;
                cmd["value"] = json!(n);
                match action {
                    "channel" if n == 1 || n == -1 => "channel",
                    "audio" | "subtitle" if (-1..=65535).contains(&n) => "tracks",
                    _ => return Err(invalid),
                }
            }
            _ => return Err(invalid),
        };
        if !d.info["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c == capability)
        {
            return Err("Device does not support this action");
        }
        if d.pending.len() >= 8 || self.receipts.len() >= 2048 {
            return Err("Receiver busy. Try again.");
        }
        d.pending.push_back((now, cmd));
        Ok(json!({"id":id}))
    }

    pub fn status(&self, id: &str) -> &'static str {
        match self.receipts.get(id) {
            Some((_, true)) => "accepted",
            Some((_, false)) => "failed",
            None if self
                .devices
                .values()
                .any(|d| d.pending.iter().any(|(_, c)| c["id"] == id)) =>
            {
                "pending"
            }
            None => "expired",
        }
    }
}

#[test]
fn targeted_delivery_is_bounded_and_requires_receiver_ack() {
    let mut room = Room::default();
    let now = Instant::now();
    let mut a = json!({"key":"a".repeat(32),"name":"TV","kind":"tv","capabilities":["open"]});
    let mut b = a.clone();
    b["key"] = json!("b".repeat(32));
    room.poll(now, "1".into(), &a).unwrap();
    room.poll(now, "2".into(), &b).unwrap();
    let mut msg = json!({"target":"1","action":"open","url":"file:///private"});
    assert!(room.send(now, "bad".into(), &msg).is_err());
    msg["url"] = json!("https://example.org/");
    for id in ["x", "y"] {
        room.send(now, id.into(), &msg).unwrap();
    }
    assert!(room.poll(now, "3".into(), &b).unwrap()["command"].is_null());
    assert_eq!(
        room.poll(now, "4".into(), &a).unwrap()["command"]["id"],
        "x"
    );
    assert_eq!(room.status("x"), "pending");
    a["ack"] = json!({"id":"x","ok":true});
    assert_eq!(
        room.poll(now, "5".into(), &a).unwrap()["command"]["id"],
        "y"
    );
    assert_eq!(room.status("x"), "accepted");
    room.retain_active(now + LEASE);
    assert_eq!(room.status("y"), "expired");
    assert!(!room.devices().to_string().contains(&"a".repeat(32)));
}

//! The PIN of the lock screen. Only a slow, salted hash is kept, and wrong guesses cost more and more time.

use std::{
    fs::{self, File},
    io::Read,
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

use argon2::Argon2;
use serde_json::{Value, json};

use crate::{config, run::Result};

const FREE_TRIES: u64 = 5;
const LONGEST_WAIT: u64 = 900;

fn path() -> PathBuf {
    config::path().with_file_name("pin.json")
}

fn load() -> Option<Value> {
    serde_json::from_slice(&fs::read(path()).ok()?).ok()
}

fn save(value: &Value) -> Result<()> {
    let part = path().with_extension("part");
    fs::write(&part, value.to_string())
        .and_then(|()| fs::set_permissions(&part, fs::Permissions::from_mode(0o600)))
        .and_then(|()| fs::rename(&part, path()))
        .map_err(|error| format!("could not save: {error}"))
}

pub fn is_set() -> bool {
    path().exists()
}

fn hash(pin: &str, salt: &str) -> Result<String> {
    let mut out = [0; 32];
    Argon2::default()
        .hash_password_into(pin.as_bytes(), salt.as_bytes(), &mut out)
        .map_err(|error| error.to_string())?;
    Ok(out.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs())
}

/// How long to wait after this many wrong guesses in a row.
fn penalty(tries: u64) -> u64 {
    match tries.checked_sub(FREE_TRIES) {
        None => 0,
        Some(more) => (30 << more.min(5)).min(LONGEST_WAIT),
    }
}

/// Seconds until the next guess counts.
pub fn wait() -> u64 {
    let until = load().map_or(0, |saved| saved["until"].as_u64().unwrap_or(0));
    until.saturating_sub(now()).min(LONGEST_WAIT) // the clock may have jumped
}

pub fn check(pin: &str) -> Result<()> {
    if !is_set() {
        return Ok(());
    }
    // An unreadable file must not open the device.
    let mut saved = load().ok_or("The PIN cannot be read. Start over from the lock screen.")?;
    let left = wait();
    if left > 0 {
        return Err(format!("Too many wrong PINs. Try again in {left} seconds."));
    }
    let salt = saved["salt"].as_str().unwrap_or_default();
    if saved["hash"] == json!(hash(pin, salt)?) {
        if saved["tries"] != json!(0) {
            saved["tries"] = json!(0);
            save(&saved)?;
        }
        return Ok(());
    }
    let tries = saved["tries"].as_u64().unwrap_or(0) + 1;
    saved["tries"] = json!(tries);
    saved["until"] = json!(now() + penalty(tries));
    save(&saved)?;
    Err("That PIN is not right.".into())
}

/// Sets, changes or (with an empty new PIN) removes it.
pub fn set(old: &str, new: &str) -> Result<()> {
    check(old)?;
    if new.is_empty() {
        return fs::remove_file(path()).map_err(|error| error.to_string());
    }
    if !(4..=8).contains(&new.len()) || !new.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("A PIN has 4 to 8 digits.".into());
    }
    let mut bytes = [0; 16];
    File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .map_err(|error| error.to_string())?;
    let salt: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    save(&json!({ "hash": hash(new, &salt)?, "salt": salt, "tries": 0, "until": 0 }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guessing_gets_slower() {
        assert_eq!([1, 4, 5, 6, 9, 99].map(penalty), [0, 0, 30, 60, 480, 900]);
    }

    #[test]
    fn hashes_depend_on_pin_and_salt() {
        let one = hash("1234", "salt-salt").unwrap();
        assert_eq!(one, hash("1234", "salt-salt").unwrap());
        assert_ne!(one, hash("1235", "salt-salt").unwrap());
        assert_ne!(one, hash("1234", "salt-salu").unwrap());
    }
}

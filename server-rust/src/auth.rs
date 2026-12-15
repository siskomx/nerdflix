use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use rand::Rng;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::db::{set_setting, setting};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Admin,
    Manager,
    Device,
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Principal {
    #[serde(rename = "kind")]
    pub role: Role,
    pub profile: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root: Option<bool>,
}

struct Pending {
    poll_hash: [u8; 32],
    name: String,
    expires: Instant,
    token: Option<String>,
    sharing: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    code: String,
    poll_secret: String,
    expires_in_sec: u64,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum PairStatus {
    Expired,
    Pending,
    Approved { token: String },
}

pub struct Auth {
    admin_hash: [u8; 32],
    stream_key: String,
    pending: Mutex<HashMap<String, Pending>>,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub fn sha(value: &str) -> [u8; 32] {
    Sha256::digest(value.as_bytes()).into()
}

pub fn token<const N: usize>() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; N]>())
}

impl Auth {
    pub fn is_root(&self, token: &str) -> bool {
        !token.is_empty() && bool::from(sha(token).ct_eq(&self.admin_hash))
    }
    pub fn init(
        db: &mut Connection,
        env_token: Option<String>,
    ) -> anyhow::Result<(Self, Option<String>)> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut first_run = None;
        let admin_hash = if let Some(secret) = env_token.filter(|secret| !secret.is_empty()) {
            sha(&secret)
        } else {
            let hash = match (
                setting(&tx, "admin_token_hash")?,
                setting(&tx, "admin_token")?,
            ) {
                (Some(saved), _) => {
                    let mut hash = [0; 32];
                    hex::decode_to_slice(saved, &mut hash)
                        .map_err(|_| anyhow::anyhow!("invalid admin_token_hash in database"))?;
                    hash
                }
                (None, Some(legacy)) if !legacy.is_empty() => sha(&legacy),
                _ => {
                    let secret = token::<24>();
                    let hash = sha(&secret);
                    first_run = Some(secret);
                    hash
                }
            };
            set_setting(&tx, "admin_token_hash", &hex::encode(hash))?;
            tx.execute("DELETE FROM settings WHERE k = 'admin_token'", [])?;
            hash
        };
        let stream_key = match setting(&tx, "stream_key")?.filter(|key| !key.is_empty()) {
            Some(key) => key,
            None => {
                let key = hex::encode(rand::random::<[u8; 32]>());
                set_setting(&tx, "stream_key", &key)?;
                key
            }
        };
        tx.commit()?;
        Ok((
            Self {
                admin_hash,
                stream_key,
                pending: Mutex::new(HashMap::new()),
            },
            first_run,
        ))
    }

    pub fn authenticate(
        &self,
        db: &Connection,
        token: &str,
    ) -> rusqlite::Result<Option<Principal>> {
        if token.is_empty() {
            return Ok(None);
        }
        let hash = sha(token);
        if bool::from(hash.ct_eq(&self.admin_hash)) {
            return Ok(Some(Principal {
                role: Role::Admin,
                profile: 1,
                id: None,
                root: Some(true),
            }));
        }
        let row = db
            .query_row(
                "SELECT id, profile_id, admin FROM devices WHERE token_hash = ?",
                [hex::encode(hash)],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()?;
        let Some((id, profile_id, admin)) = row else {
            return Ok(None);
        };
        db.execute(
            "UPDATE devices SET last_seen = ? WHERE id = ?",
            params![now_ms(), id],
        )?;
        let (role, profile) = match admin {
            0 => (Role::Device, profile_id),
            2 => (Role::Manager, 1),
            _ => (Role::Admin, 1),
        };
        Ok(Some(Principal {
            role,
            profile,
            id: Some(id),
            root: None,
        }))
    }

    pub fn start_pairing(&self, name: &str, sharing: bool) -> Option<Pairing> {
        let mut pending = self.pending.lock().unwrap();
        pending.retain(|_, entry| entry.expires > Instant::now());
        if pending.len() >= 20 {
            return None;
        }
        let mut rng = rand::rng();
        let code = loop {
            let code = format!("{:06}", rng.random_range(0..1_000_000));
            if !pending.contains_key(&code) {
                break code;
            }
        };
        let mut name: String = name
            .chars()
            .scan(0, |length, ch| {
                *length += ch.len_utf16();
                (*length <= 60).then_some(ch)
            })
            .collect();
        if name.is_empty() {
            name.push_str("device");
        }
        let poll_secret = hex::encode(rand::random::<[u8; 16]>());
        pending.insert(
            code.clone(),
            Pending {
                poll_hash: sha(&poll_secret),
                name,
                expires: Instant::now() + Duration::from_secs(300),
                token: None,
                sharing,
            },
        );
        Some(Pairing {
            code,
            poll_secret,
            expires_in_sec: 300,
        })
    }

    pub fn approve(
        &self,
        db: &Connection,
        code: &str,
        profile: i64,
        admin: bool,
    ) -> rusqlite::Result<Option<String>> {
        let mut pending = self.pending.lock().unwrap();
        let Some(entry) = pending.get_mut(code).filter(|entry| {
            entry.expires > Instant::now() && entry.token.is_none() && !entry.sharing
        }) else {
            return Ok(None);
        };
        let secret = token::<32>();
        db.execute(
            "INSERT INTO devices (name, token_hash, created_at, profile_id, admin) VALUES (?, ?, ?, ?, ?)",
            params![entry.name, hex::encode(sha(&secret)), now_ms(), profile, admin],
        )?;
        entry.token = Some(secret);
        Ok(Some(entry.name.clone()))
    }

    /// A desktop app asked to share its folders. Approving mints the agent key the app would otherwise be given by hand.
    pub fn approve_sharing(&self, db: &Connection, code: &str) -> rusqlite::Result<Option<String>> {
        let mut pending = self.pending.lock().unwrap();
        let Some(entry) = pending.get_mut(code).filter(|entry| {
            entry.expires > Instant::now() && entry.token.is_none() && entry.sharing
        }) else {
            return Ok(None);
        };
        let secret = format!("hmpa_{}", token::<32>());
        db.execute(
            "INSERT INTO agents (name,token_hash,created) VALUES (?,?,?)",
            params![entry.name, hex::encode(sha(&secret)), now_ms()],
        )?;
        entry.token = Some(secret);
        Ok(Some(entry.name.clone()))
    }

    pub fn poll(&self, code: &str, secret: &str) -> PairStatus {
        let mut pending = self.pending.lock().unwrap();
        let Some(entry) = pending.get_mut(code).filter(|entry| {
            entry.expires > Instant::now() && bool::from(entry.poll_hash.ct_eq(&sha(secret)))
        }) else {
            return PairStatus::Expired;
        };
        let Some(token) = entry.token.take() else {
            return PairStatus::Pending;
        };
        pending.remove(code);
        PairStatus::Approved { token }
    }

    pub fn sign_stream(&self, id: i64, expiration: i64) -> String {
        self.sign_stream_message(&format!("{id}.{expiration}"))
    }

    pub(crate) fn sign_live_transport(&self, channel: i64, expiration: i64) -> String {
        self.sign_stream_message(&format!("live-ts.{channel}.{expiration}"))
    }

    fn sign_stream_message(&self, message: &str) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(self.stream_key.as_bytes())
            .expect("HMAC accepts any key length");
        mac.update(message.as_bytes());
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    }

    pub fn verify_stream(&self, id: i64, expiration: i64, signature: &str) -> bool {
        expiration.saturating_mul(1000) >= now_ms()
            && bool::from(sha(&self.sign_stream(id, expiration)).ct_eq(&sha(signature)))
    }

    pub(crate) fn verify_live_transport(
        &self,
        channel: i64,
        expiration: i64,
        signature: &str,
    ) -> bool {
        expiration.saturating_mul(1000) >= now_ms()
            && bool::from(
                sha(&self.sign_live_transport(channel, expiration)).ct_eq(&sha(signature)),
            )
    }
}

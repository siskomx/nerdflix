use std::{
    collections::{BTreeMap, HashMap},
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::Duration,
};

use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit},
};
use axum::{
    Extension, Json,
    extract::{Path as RoutePath, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
    time::{sleep, timeout},
};

use crate::{
    account::library_only,
    auth::Principal,
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
};

const TYPES: &[&str] = &["smb", "sftp", "ftp", "webdav", "http", "s3"];
type Config = BTreeMap<String, String>;

#[derive(Default)]
struct Process {
    child: Option<Child>,
    online: bool,
    error: Option<&'static str>,
}

#[derive(Default)]
pub struct Mounts {
    pub dir: Option<PathBuf>,
    processes: Mutex<HashMap<i64, Process>>,
    changes: tokio::sync::Mutex<()>,
}

impl Mounts {
    pub fn from_env() -> Self {
        let dir = env::var_os("REMOTES_DIR")
            .filter(|dir| !dir.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                Path::new("/remotes")
                    .is_dir()
                    .then(|| PathBuf::from("/remotes"))
            });
        Self {
            dir,
            ..Self::default()
        }
    }

    fn point(&self, id: i64) -> Option<PathBuf> {
        Some(self.dir.as_ref()?.join(id.to_string()))
    }

    fn status(&self, id: i64) -> (&'static str, Option<&'static str>) {
        let mut processes = self.processes.lock().unwrap();
        let Some(process) = processes.get_mut(&id) else {
            return ("offline", None);
        };
        if process
            .child
            .as_mut()
            .is_some_and(|child| child.try_wait().ok().flatten().is_some())
        {
            process.online = false;
            process.child = None;
            process.error = Some("mount exited");
        }
        let status = if process.online {
            "online"
        } else if process.child.is_some() {
            "mounting"
        } else {
            "offline"
        };
        (status, process.error)
    }

    async fn mount(
        &self,
        id: i64,
        kind: &str,
        path: &str,
        config: Config,
        data: &Path,
    ) -> Result<PathBuf, &'static str> {
        let _guard = self.changes.lock().await;
        let point = self.point(id).ok_or("remote shares need rclone and FUSE")?;
        self.unmount_inner(id, &point).await;
        let rclone = env::var_os("RCLONE").unwrap_or_else(|| "rclone".into());
        let mut command = Command::new(&rclone);
        // A mount of a missing folder or server succeeds and looks empty, so list it first.
        let mut check = Command::new(&rclone);
        for command in [&mut command, &mut check] {
            command
                .kill_on_drop(true)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
        }
        let prefix = format!("RCLONE_CONFIG_R{id}_");
        command.env(format!("{prefix}TYPE"), kind);
        check.env(format!("{prefix}TYPE"), kind);
        for (key, mut value) in config {
            if key == "pass" {
                value = obscure(&rclone, &value).await?;
            }
            let key = format!("{prefix}{}", key.to_ascii_uppercase());
            command.env(&key, &value);
            check.env(key, value);
        }
        check.args(["lsf", &format!("R{id}:{path}"), "--contimeout", "10s"]);
        check.args([
            "--timeout",
            "10s",
            "--retries",
            "1",
            "--low-level-retries",
            "1",
        ]);
        match timeout(Duration::from_secs(20), check.status()).await {
            Ok(Ok(status)) if status.success() => {}
            Ok(Err(error)) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err("rclone is not installed");
            }
            _ => return Err("could not open that folder. Check the address, sign-in and folder"),
        }
        tokio::fs::create_dir_all(&point)
            .await
            .map_err(|_| "could not create the mount point")?;
        let cache = data.join("rclone-cache");
        command
            .args(["mount", &format!("R{id}:{path}")])
            .arg(&point)
            .args([
                "--read-only",
                "--vfs-cache-mode",
                "full",
                "--vfs-cache-max-size",
                "2G",
                "--cache-dir",
            ])
            .arg(cache)
            .args([
                "--dir-cache-time",
                "5m",
                "--no-modtime",
                "--contimeout",
                "15s",
                "--timeout",
                "30s",
                "--retries",
                "2",
            ]);
        let child = command.spawn().map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                "rclone is not installed"
            } else {
                "could not start rclone"
            }
        })?;
        self.processes.lock().unwrap().insert(
            id,
            Process {
                child: Some(child),
                ..Process::default()
            },
        );
        for _ in 0..40 {
            if self.status(id).0 == "offline" {
                return Err("mount exited");
            }
            if mounted(&point).await {
                if let Some(process) = self.processes.lock().unwrap().get_mut(&id) {
                    process.online = true;
                }
                return Ok(point);
            }
            sleep(Duration::from_millis(500)).await;
        }
        self.unmount_inner(id, &point).await;
        self.processes.lock().unwrap().insert(
            id,
            Process {
                error: Some("timed out waiting for the mount"),
                ..Process::default()
            },
        );
        Err("timed out waiting for the mount")
    }

    async fn unmount(&self, id: i64) {
        let _guard = self.changes.lock().await;
        if let Some(point) = self.point(id) {
            self.unmount_inner(id, &point).await;
        }
    }

    async fn unmount_inner(&self, id: i64, point: &Path) {
        let existing = { self.processes.lock().unwrap().remove(&id) };
        if let Some(mut child) = existing.and_then(|p| p.child) {
            let _ = child.kill().await;
        }
        if mounted(point).await {
            let mut cmd = Command::new("fusermount3");
            cmd.args(["-uz"])
                .arg(point)
                .kill_on_drop(true)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let _ = timeout(Duration::from_secs(3), cmd.status()).await;
        }
    }
}

async fn mounted(point: &Path) -> bool {
    let Ok(mounts) = tokio::fs::read_to_string("/proc/self/mountinfo").await else {
        return false;
    };
    let target = dunce::canonicalize(point).unwrap_or_else(|_| point.into());
    mounts
        .lines()
        .filter_map(|line| line.split_whitespace().nth(4))
        .any(|part| {
            Path::new(
                &part
                    .replace("\\040", " ")
                    .replace("\\011", "\t")
                    .replace("\\134", "\\"),
            ) == target
        })
}

async fn obscure(binary: &std::ffi::OsStr, password: &str) -> Result<String, &'static str> {
    if password.contains(['\n', '\r']) {
        return Err("password must fit on one line");
    }
    let mut child = Command::new(binary)
        .args(["obscure", "-"])
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "could not start rclone")?;
    let mut input = child.stdin.take().ok_or("could not send rclone password")?;
    input
        .write_all(password.as_bytes())
        .await
        .map_err(|_| "could not send rclone password")?;
    input
        .write_all(b"\n")
        .await
        .map_err(|_| "could not send rclone password")?;
    drop(input);
    let output = child
        .stdout
        .take()
        .ok_or("could not read rclone password")?;
    let mut bytes = Vec::new();
    timeout(
        Duration::from_secs(5),
        output.take(4096).read_to_end(&mut bytes),
    )
    .await
    .map_err(|_| "rclone password preparation timed out")?
    .map_err(|_| "could not read rclone password")?;
    if !timeout(Duration::from_secs(5), child.wait())
        .await
        .is_ok_and(|result| result.is_ok_and(|status| status.success()))
    {
        return Err("could not prepare rclone password");
    }
    String::from_utf8(bytes)
        .map(|value| value.trim().to_owned())
        .map_err(|_| "could not prepare rclone password")
}

fn key(dir: &Path) -> anyhow::Result<Aes256Gcm> {
    let file = dir.join("remotes.key");
    let key = match fs::read(&file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(dir)?;
            let mut temp = tempfile::Builder::new()
                .prefix(".remote-key-")
                .tempfile_in(dir)?;
            let key = rand::random::<[u8; 32]>();
            temp.write_all(&key)?;
            match temp.persist_noclobber(&file) {
                Ok(_) => key.to_vec(),
                Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                    fs::read(file)?
                }
                Err(error) => return Err(error.into()),
            }
        }
        Err(error) => return Err(error.into()),
    };
    Aes256Gcm::new_from_slice(&key).map_err(|_| anyhow::anyhow!("invalid remote credentials key"))
}

fn seal(dir: &Path, config: &Config) -> anyhow::Result<String> {
    let iv = rand::random::<[u8; 12]>();
    let bytes = serde_json::to_vec(config)?;
    let encoded = key(dir)?
        .encrypt(Nonce::from_slice(&iv), bytes.as_ref())
        .map_err(|_| anyhow::anyhow!("could not encrypt remote credentials"))?;
    let (raw, tag) = encoded.split_at(encoded.len() - 16);
    Ok(STANDARD.encode([iv.as_slice(), tag, raw].concat()))
}

fn unseal(dir: &Path, config: &str) -> anyhow::Result<Config> {
    let bytes = STANDARD.decode(config)?;
    if bytes.len() < 28 {
        anyhow::bail!("invalid encrypted remote credentials");
    }
    let (iv, rest) = bytes.split_at(12);
    let (tag, raw) = rest.split_at(16);
    let decoded = key(dir)?
        .decrypt(Nonce::from_slice(iv), [raw, tag].concat().as_ref())
        .map_err(|_| anyhow::anyhow!("could not decrypt remote credentials"))?;
    Ok(serde_json::from_slice(&decoded)?)
}

pub fn rotate_agent_urls(
    db: &Connection,
    dir: &Path,
    old: &str,
    fresh: &str,
) -> ApiResult<Vec<i64>> {
    let mut changed = Vec::new();
    for row in rows(db, "SELECT id,cfg FROM remotes WHERE type='http'", [])? {
        let Some(id) = row["id"].as_i64() else {
            continue;
        };
        let Ok(mut cfg) = unseal(dir, row["cfg"].as_str().unwrap_or("")) else {
            continue;
        };
        let Some(url) = cfg.get_mut("url").filter(|value| value.contains(old)) else {
            continue;
        };
        *url = url.replace(old, fresh);
        let sealed = seal(dir, &cfg).map_err(ApiError::internal)?;
        db.execute("UPDATE remotes SET cfg=? WHERE id=?", params![sealed, id])?;
        changed.push(id);
    }
    Ok(changed)
}

pub fn remount(state: Shared, ids: Vec<i64>) {
    if state.mounts.dir.is_none() {
        return;
    }
    tokio::spawn(async move {
        for id in ids {
            let _ = mount(&state, id).await;
        }
    });
}

pub async fn remove_agent_remotes(state: &Shared, agent: i64) -> ApiResult<()> {
    if state.mounts.dir.is_none() {
        return Ok(());
    }
    let ids = with_db(state.clone(), move |db, state| {
        let needle = format!("/{agent}/fs/");
        Ok(
            rows(db, "SELECT id,cfg FROM remotes WHERE type='http'", [])?
                .into_iter()
                .filter_map(|row| {
                    let cfg = unseal(&state.data_dir, row["cfg"].as_str()?).ok()?;
                    let path = url::Url::parse(cfg.get("url")?).ok()?;
                    (path.path().starts_with("/agent-relay/") && path.path().contains(&needle))
                        .then(|| row["id"].as_i64())
                        .flatten()
                })
                .collect::<Vec<_>>(),
        )
    })
    .await?;
    for id in ids {
        remove_remote(state, id).await?;
    }
    Ok(())
}

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile};
    api.route("/remotes", Method::GET, Profile, get(remotes));
    api.route("/remotes", Method::POST, Adults, post(add));
    api.route("/remotes/{id}/retry", Method::POST, Adults, post(retry));
    api.route("/remotes/{id}", Method::DELETE, Adults, delete(remove));
}

fn remote(db: &Connection, id: i64) -> ApiResult<Value> {
    rows(db, "SELECT id,name,type,path FROM remotes WHERE id=?", [id])?
        .pop()
        .ok_or_else(ApiError::missing)
}

fn output(state: &Shared, mut row: Value) -> Value {
    let id = row["id"].as_i64().unwrap();
    let (status, error) = state.mounts.status(id);
    row["status"] = json!(status);
    row["mountPath"] = json!(state.mounts.point(id));
    if let Some(error) = error {
        row["error"] = json!(error);
    }
    row
}

async fn remotes(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    let available = state.mounts.dir.is_some();
    let shares = if available {
        let list = with_db(state.clone(), |db, _| {
            Ok(rows(
                db,
                "SELECT id,name,type,path FROM remotes ORDER BY id",
                [],
            )?)
        })
        .await?;
        list.into_iter()
            .map(|row| output(&state, row))
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    Ok(Json(
        json!({"available":available,"types":TYPES,"remotes":shares}),
    ))
}

struct Spec {
    name: String,
    kind: String,
    path: String,
    cfg: Config,
}

fn parse(body: &Value) -> ApiResult<Spec> {
    let name: String = body["name"]
        .as_str()
        .unwrap_or("")
        .trim()
        .chars()
        .take(40)
        .collect();
    if name.is_empty() {
        return Err(ApiError::bad("name required"));
    }
    let kind = body["type"]
        .as_str()
        .filter(|kind| TYPES.contains(kind))
        .ok_or_else(|| ApiError::bad(format!("type must be one of {}", TYPES.join(", "))))?;
    let (fields, required): (&[&str], &str) = match kind {
        "smb" => (&["host", "user", "pass", "port", "domain"], "host"),
        "sftp" | "ftp" => (&["host", "user", "pass", "port"], "host"),
        "webdav" => (&["url", "user", "pass", "vendor"], "url"),
        "http" => (&["url"], "url"),
        _ => (
            &[
                "provider",
                "access_key_id",
                "secret_access_key",
                "endpoint",
                "region",
            ],
            "access_key_id",
        ),
    };
    let cfg: Config = fields
        .iter()
        .filter_map(|key| {
            Some((
                key.to_string(),
                body[*key]
                    .as_str()
                    .filter(|v| v.len() < 500 && !v.trim().is_empty())?
                    .trim()
                    .into(),
            ))
        })
        .collect();
    if !cfg.contains_key(required) {
        return Err(ApiError::bad(format!("{required} required")));
    }
    let path = body["path"]
        .as_str()
        .unwrap_or("")
        .trim()
        .trim_start_matches('/');
    if path.contains("..") || path.contains(['\\', '\0']) || path.len() > 500 {
        return Err(ApiError::bad("bad path"));
    }
    Ok(Spec {
        name,
        kind: kind.into(),
        path: path.into(),
        cfg,
    })
}

async fn mount(state: &Shared, id: i64) -> ApiResult<PathBuf> {
    let (row, cfg) = with_db(state.clone(), move |db, state| {
        let row = remote(db, id)?;
        let cfg: String = db.query_row("SELECT cfg FROM remotes WHERE id=?", [id], |r| r.get(0))?;
        let cfg = unseal(&state.data_dir, &cfg).map_err(ApiError::internal)?;
        Ok((row, cfg))
    })
    .await?;
    state
        .mounts
        .mount(
            id,
            row["type"].as_str().unwrap_or(""),
            row["path"].as_str().unwrap_or(""),
            cfg,
            &state.data_dir,
        )
        .await
        .map_err(ApiError::upstream)
}

pub fn start(state: &Shared) -> Option<tokio::task::JoinHandle<()>> {
    state.mounts.dir.as_ref()?;
    let state = state.clone();
    Some(tokio::spawn(async move {
        let Ok(ids) = with_db(state.clone(), |db, _| {
            Ok(rows(db, "SELECT id FROM remotes ORDER BY id", [])?)
        })
        .await
        else {
            return;
        };
        for id in ids.iter().filter_map(|row| row["id"].as_i64()) {
            let _ = mount(&state, id).await;
        }
    }))
}

async fn register(state: &Shared, spec: Spec) -> ApiResult<(i64, PathBuf)> {
    let id = with_db(state.clone(), move |db, state| {
        let exists = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM remotes WHERE name=?)",
            [&spec.name],
            |r| r.get::<_, bool>(0),
        )?;
        if exists {
            return Err(ApiError::bad("a remote with that name exists"));
        }
        let cfg = seal(&state.data_dir, &spec.cfg).map_err(ApiError::internal)?;
        Ok(db
            .prepare("INSERT INTO remotes (name,type,path,cfg) VALUES (?,?,?,?)")?
            .insert(params![spec.name, spec.kind, spec.path, cfg])?)
    })
    .await?;
    match mount(state, id).await {
        Ok(folder) => Ok((id, folder)),
        Err(error) => {
            with_db(state.clone(), move |db, _| {
                db.execute("DELETE FROM remotes WHERE id=?", [id])?;
                Ok(())
            })
            .await?;
            Err(error)
        }
    }
}

async fn library(
    state: &Shared,
    id: i64,
    folder: PathBuf,
    category: Option<i64>,
) -> ApiResult<Option<Value>> {
    with_db(state.clone(),move|db,_|{
        let name=remote(db,id)?["name"].as_str().unwrap_or("").to_owned();
        let path=folder.to_str().ok_or_else(||ApiError::bad("invalid mount path"))?;
        if let Some(category)=category
            && !db.query_row("SELECT EXISTS(SELECT 1 FROM categories WHERE id=?)",[category],|r|r.get::<_,bool>(0))?{return Ok(None);}
        if db.execute("INSERT OR IGNORE INTO libraries (name,path,category_id) VALUES (?,?,?)",params![name,path,category])?==0{return Ok(None);}
        Ok(Some(json!({"id":db.last_insert_rowid(),"name":name,"path":path,"categoryId":category,"ownerProfile":null})))
    }).await
}

fn unavailable() -> Response {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(
            json!({"error":"remote shares need rclone and FUSE (see docs/external-libraries.md)"}),
        ),
    )
        .into_response()
}

async fn add(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult<Response> {
    library_only(p)?;
    if state.mounts.dir.is_none() {
        return Ok(unavailable());
    }
    let body = body.map_or(Value::Null, |Json(body)| body);
    let spec = parse(&body)?;
    let (id, folder) = register(&state, spec).await?;
    let row = with_db(state.clone(), move |db, _| remote(db, id)).await?;
    let mut out = output(&state, row);
    if body.get("categoryId").is_some() || body["library"] == true {
        let category = body["categoryId"]
            .as_i64()
            .or_else(|| body["categoryId"].as_str()?.parse().ok());
        if let Some(library) = library(&state, id, folder, category).await? {
            out["library"] = library;
        } else {
            out["libraryError"] = json!("unknown category");
        }
    }
    Ok(Json(out).into_response())
}

async fn retry(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult<Response> {
    library_only(p)?;
    if state.mounts.dir.is_none() {
        return Ok(unavailable());
    }
    mount(&state, id).await?;
    let row = with_db(state.clone(), move |db, _| remote(db, id)).await?;
    Ok(Json(output(&state, row)).into_response())
}

async fn remove(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult {
    library_only(p)?;
    remove_remote(&state, id).await?;
    Ok(ok())
}

pub async fn remove_remote(state: &Shared, id: i64) -> ApiResult<()> {
    let folder = state.mounts.point(id);
    state.mounts.unmount(id).await;
    with_db(state.clone(), move |db, _| {
        let tx = db.transaction()?;
        if tx.execute("DELETE FROM remotes WHERE id=?", [id])? == 0 {
            return Err(ApiError::missing());
        }
        if let Some(folder) = folder.as_deref().and_then(Path::to_str) {
            let sep = std::path::MAIN_SEPARATOR;
            let prefix = format!("{folder}{sep}");
            tx.execute(
                "DELETE FROM libraries WHERE path=?1 OR substr(path,1,length(?2))=?2",
                params![folder, prefix],
            )?;
            for table in ["media", "books", "photos", "comics", "games"] {
                tx.execute(
                    &format!("UPDATE {table} SET missing=1 WHERE substr(path,1,length(?1))=?1"),
                    [&prefix],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    })
    .await
}

pub async fn add_agent_folder(
    state: &Shared,
    agent: i64,
    folder: &str,
    category: Option<i64>,
) -> ApiResult<Response> {
    if state.mounts.dir.is_none() {
        return Ok(unavailable());
    }
    if !(1..=60).contains(&folder.len())
        || !folder
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || b"_. ()-".contains(&v))
    {
        return Err(ApiError::bad("bad folder"));
    }
    let label = folder.to_owned();
    let spec = with_db(state.clone(), move |db, state| {
        let who: String = db
            .query_row("SELECT name FROM agents WHERE id=?", [agent], |row| {
                row.get(0)
            })
            .optional()?
            .ok_or_else(|| ApiError::bad("bad folder"))?;
        let key = crate::db::setting(db, "agent_relay_key")?.unwrap_or_default();
        let folder =
            percent_encoding::utf8_percent_encode(&label, percent_encoding::NON_ALPHANUMERIC);
        let url = format!(
            "http://127.0.0.1:{}/agent-relay/{key}/{agent}/fs/{folder}/",
            state.port
        );
        parse(&json!({"name":format!("{who} / {label}"),"type":"http","url":url}))
    })
    .await?;
    let (id, path) = register(state, spec).await?;
    let lib = library(state, id, path, category).await?;
    let mut result = json!({"remote":id});
    if let Some(lib) = lib {
        result["library"] = lib;
    } else {
        result["libraryError"] = json!("unknown category");
    }
    Ok(Json(result).into_response())
}

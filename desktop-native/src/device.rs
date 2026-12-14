use std::{
    collections::{BTreeMap, BTreeSet},
    io::{SeekFrom, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
};

use anyhow::{Context, Result, bail};
use axum::{
    Router,
    body::Body,
    extract::{Path as RoutePath, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, BufReader},
    net::TcpListener,
    task::JoinHandle,
};
use tokio_util::io::ReaderStream;

use nerdflix_library_core::{MediaKind, media_kind};

const MAX_INDEX: usize = 20_000;
const MAX_DEPTH: u8 = 25;

#[derive(Clone, Deserialize, Serialize)]
struct Folder {
    id: String,
    path: PathBuf,
    label: String,
}

#[derive(Clone)]
struct File {
    id: String,
    folder: String,
    name: String,
    path: PathBuf,
    root: PathBuf,
}

#[derive(Default)]
struct Catalog {
    folders: Vec<Folder>,
    files: BTreeMap<String, File>,
    indexed: bool,
}

struct Library {
    catalog: Mutex<Catalog>,
    registry: PathBuf,
    ticket: String,
}

pub struct DeviceLibrary {
    inner: Arc<Library>,
    media_url: String,
    task: JoinHandle<()>,
}

impl Drop for DeviceLibrary {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl DeviceLibrary {
    pub async fn open(data_dir: PathBuf) -> Result<Self> {
        tokio::fs::create_dir_all(&data_dir).await?;
        let registry = data_dir.join("device-folders.json");
        let folders = match tokio::fs::read(&registry).await {
            Ok(data) => {
                serde_json::from_slice(&data).context("Device folder registry is invalid")?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(error.into()),
        };
        let ticket = uuid::Uuid::new_v4().simple().to_string();
        let inner = Arc::new(Library {
            catalog: Mutex::new(Catalog {
                folders,
                ..Catalog::default()
            }),
            ticket,
            registry,
        });
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let media_url = format!("http://{}/{}/media", listener.local_addr()?, inner.ticket);
        let router = Router::new()
            .route("/{ticket}/media/{id}", get(media))
            .with_state(inner.clone());
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        Ok(Self {
            inner,
            media_url,
            task,
        })
    }

    pub async fn action(
        &self,
        method: String,
        args: Value,
        chosen_folder: Option<PathBuf>,
    ) -> Result<Value> {
        let library = self.inner.clone();
        let endpoint = self.media_url.clone();
        tokio::task::spawn_blocking(move || library.action(&method, args, chosen_folder, &endpoint))
            .await?
    }
}

impl Library {
    fn action(
        &self,
        method: &str,
        args: Value,
        chosen_folder: Option<PathBuf>,
        media_url: &str,
    ) -> Result<Value> {
        if method == "batch" {
            return Ok(serde_json::from_str(
                &nerdflix_library_core::dispatch_json(&args["request"].to_string()),
            )?);
        }
        let mut catalog = self
            .catalog
            .lock()
            .map_err(|_| anyhow::anyhow!("Device folders are unavailable"))?;
        let wanted = args["folder"].as_str().unwrap_or("");
        match method {
            "list" => Ok(json!(
                catalog
                    .folders
                    .iter()
                    .map(|f| json!({"id":f.id,"label":f.label}))
                    .collect::<Vec<_>>()
            )),
            "add" => {
                let Some(chosen) = chosen_folder else {
                    return Ok(json!({}));
                };
                let path =
                    std::fs::canonicalize(chosen).context("Couldn't open the selected folder")?;
                if !path.is_dir() {
                    bail!("Choose a folder");
                }
                if let Some(folder) = catalog.folders.iter().find(|f| f.path == path) {
                    return Ok(json!({"id": folder.id}));
                }
                if catalog.folders.len() >= 64 {
                    bail!("Remove a folder before adding another");
                }
                let label = path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("Media folder")
                    .to_owned();
                let folder = Folder {
                    id: uuid::Uuid::new_v4().to_string(),
                    path,
                    label,
                };
                let added = folder.id.clone();
                let mut next = catalog.folders.clone();
                next.push(folder);
                self.persist(&next)?;
                catalog.folders = next;
                catalog.indexed = false;
                Ok(json!({"id": added}))
            }
            "remove" => {
                let mut next = catalog.folders.clone();
                next.retain(|folder| folder.id != wanted);
                self.persist(&next)?;
                catalog.folders = next;
                catalog.files.retain(|_, file| file.folder != wanted);
                Ok(json!({"ok":true}))
            }
            "scan" => {
                catalog.index(wanted);
                Ok(json!({"files":catalog.files.len()}))
            }
            "items" => {
                if !catalog.indexed {
                    catalog.index("");
                }
                let items: Vec<_> = catalog
                    .files
                    .values()
                    .filter(|file| wanted.is_empty() || file.folder == wanted)
                    .map(|file| json!({"id":file.id,"name":file.name}))
                    .collect();
                Ok(json!(items))
            }
            "url" => {
                let id = args["id"].as_str().context("Choose a file")?;
                if !catalog.files.contains_key(id) {
                    bail!("File is unavailable");
                }
                Ok(json!(format!("{media_url}/{id}")))
            }
            _ => bail!("Unsupported device library operation"),
        }
    }

    fn persist(&self, folders: &[Folder]) -> Result<()> {
        let mut file = tempfile::NamedTempFile::new_in(
            self.registry
                .parent()
                .context("Missing device data directory")?,
        )?;
        file.write_all(&serde_json::to_vec(folders)?)?;
        file.as_file().sync_all()?;
        file.persist(&self.registry)?;
        Ok(())
    }
}

impl Catalog {
    fn index(&mut self, wanted: &str) {
        if wanted.is_empty() {
            self.files.clear();
        } else {
            self.files.retain(|_, file| file.folder != wanted);
        }
        for folder in self
            .folders
            .iter()
            .filter(|folder| wanted.is_empty() || folder.id == wanted)
        {
            let mut queue = vec![(folder.path.clone(), 0u8)];
            let mut visited = BTreeSet::new();
            while let Some((dir, depth)) = queue.pop() {
                if self.files.len() >= MAX_INDEX || visited.len() >= MAX_INDEX {
                    break;
                }
                let Ok(dir) = std::fs::canonicalize(dir) else {
                    continue;
                };
                if !dir.starts_with(&folder.path) || !visited.insert(dir.clone()) {
                    continue;
                }
                let Ok(entries) = std::fs::read_dir(&dir) else {
                    continue;
                };
                for entry in entries.flatten() {
                    if self.files.len() >= MAX_INDEX {
                        break;
                    }
                    let Ok(kind) = entry.file_type() else {
                        continue;
                    };
                    if kind.is_dir() && depth < MAX_DEPTH && queue.len() < MAX_INDEX {
                        queue.push((entry.path(), depth + 1));
                    } else if kind.is_file() {
                        let Some(name) = entry
                            .file_name()
                            .into_string()
                            .ok()
                            .filter(|name| media_kind(name).is_some())
                        else {
                            continue;
                        };
                        let path = entry.path();
                        let Ok(relative) = path.strip_prefix(&folder.path) else {
                            continue;
                        };
                        let mut digest = Sha256::new();
                        digest.update(folder.id.as_bytes());
                        digest.update([0]);
                        digest.update(relative.as_os_str().as_encoded_bytes());
                        let id = format!("{:x}", digest.finalize());
                        self.files.insert(
                            id.clone(),
                            File {
                                id,
                                folder: folder.id.clone(),
                                name,
                                path,
                                root: folder.path.clone(),
                            },
                        );
                    }
                }
            }
        }
        if wanted.is_empty() {
            self.indexed = true;
        }
    }
}

fn range(header: &str, length: u64) -> Option<(u64, u64)> {
    let raw = header.strip_prefix("bytes=")?;
    if length == 0 || raw.contains(',') {
        return None;
    }
    let (start, end) = raw.split_once('-')?;
    if start.is_empty() {
        let count: u64 = end.parse().ok()?;
        return (count > 0).then_some((length.saturating_sub(count), length - 1));
    }
    let start: u64 = start.parse().ok()?;
    let end = if end.is_empty() {
        length - 1
    } else {
        end.parse::<u64>().ok()?.min(length - 1)
    };
    (start <= end).then_some((start, end))
}

fn mime(name: &str) -> &'static str {
    match name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "ts" => "video/mp2t",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "aac" => "audio/aac",
        "ogg" | "opus" => "audio/ogg",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        _ => match media_kind(name) {
            Some(MediaKind::Video) => "video/mpeg",
            _ => "application/octet-stream",
        },
    }
}

async fn media(
    State(state): State<Arc<Library>>,
    RoutePath((ticket, id)): RoutePath<(String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    use subtle::ConstantTimeEq;
    let missing = || StatusCode::NOT_FOUND.into_response();
    if !bool::from(ticket.as_bytes().ct_eq(state.ticket.as_bytes())) {
        return missing();
    }
    let Some(item) = state
        .catalog
        .lock()
        .ok()
        .and_then(|c| c.files.get(&id).cloned())
    else {
        return missing();
    };
    let Ok(path) = tokio::fs::canonicalize(&item.path).await else {
        return missing();
    };
    if !path.starts_with(&item.root) {
        return missing();
    }
    let Ok(mut file) = tokio::fs::File::open(path).await else {
        return missing();
    };
    let Ok(meta) = file.metadata().await else {
        return missing();
    };
    if !meta.is_file() {
        return missing();
    }
    let length = meta.len();
    let mut reply = Response::builder()
        .header("accept-ranges", "bytes")
        .header("cache-control", "no-store")
        .header("content-type", mime(&item.name))
        .header("x-content-type-options", "nosniff");
    let count = if let Some(request) = headers.get("range") {
        let Some((start, end)) = request.to_str().ok().and_then(|s| range(s, length)) else {
            return (
                StatusCode::RANGE_NOT_SATISFIABLE,
                [("content-range", format!("bytes */{length}"))],
            )
                .into_response();
        };
        if file.seek(SeekFrom::Start(start)).await.is_err() {
            return missing();
        }
        reply = reply
            .status(StatusCode::PARTIAL_CONTENT)
            .header("content-range", format!("bytes {start}-{end}/{length}"));
        end - start + 1
    } else {
        length
    };
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from_stream(ReaderStream::new(file.take(count)))
    };
    reply
        .header("content-length", count)
        .body(body)
        .unwrap_or_else(|_| missing())
}

/// Stdio protocol for the Electron main process. Paths are accepted only here,
/// after its own native chooser returns; renderers receive opaque handles.
pub async fn stdio(data_dir: PathBuf) -> Result<()> {
    let library = DeviceLibrary::open(data_dir).await?;
    println!("{}", json!({"ready":true}));
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        if line.len() > 4 << 20 {
            bail!("Device request is too large");
        }
        let request: Value = serde_json::from_str(&line)?;
        let method = request["method"]
            .as_str()
            .context("Device method required")?
            .to_owned();
        let chosen = if method == "add" {
            request["chosenFolder"].as_str().map(PathBuf::from)
        } else {
            None
        };
        let out = library
            .action(method, request["args"].clone(), chosen)
            .await;
        let reply = match out {
            Ok(value) => json!({"id":request["id"],"value":value}),
            Err(error) => json!({"id":request["id"],"error":error.to_string()}),
        };
        println!("{reply}");
    }
    Ok(())
}

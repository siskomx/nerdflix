//! Copies one video from another Nerdflix server into a library here. The other server signs a
//! link for a profile that may copy. This server then fetches the original file in blocks and
//! checks each one, so a copy continues after a lost connection or a restart.
use std::{path::Path as FilePath, sync::atomic::Ordering::Relaxed, time::Duration};

use axum::{
    Extension, Json,
    extract::{Path, Query, State},
    http::Method,
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use url::{Host, Url};

use crate::db::{rows, set_setting, setting};
use crate::{
    account::{admin_only, library_only},
    addons::{self, FULL, MAX_SAVE, Progress},
    auth::{Principal, Role, now_ms},
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
    network, playback, scanner,
};

const BLOCK: u64 = 8 << 20;
/// Long enough for a big film on a slow connection. Every block checks the permission again.
const TTL: i64 = 3 * 86_400;
const SERVERS: &str = "copy_servers";
const REFUSED: &str = "The other server no longer allows this copy. Choose Save a copy on the title again to continue.";

pub fn routes(api: &mut Api) {
    api.route("/media/{id}/copy", Method::GET, Access::Adults, get(ticket));
    api.route("/copy/{id}", Method::GET, Access::Public, get(block));
    api.route("/copies", Method::POST, Access::Adults, post(start));
    api.route("/copies/servers", Method::GET, Access::Adults, get(servers));
    api.route(
        "/copies/servers",
        Method::PUT,
        Access::Adults,
        put(set_servers),
    );
}

// The server that has the file

/// Admins and managers may copy. Anyone else needs the permission, which children cannot have.
pub fn may_copy(db: &Connection, p: Principal) -> rusqlite::Result<bool> {
    Ok(p.role != Role::Device
        || db
            .query_row(
                "SELECT kids = 0 AND can_copy <> 0 FROM profiles WHERE id = ?",
                [p.profile],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(false))
}

fn copy_name(row: &Value) -> Option<String> {
    let extension = FilePath::new(row["path"].as_str()?).extension()?.to_str()?;
    let title = row["title"].as_str()?;
    let year = row["year"].as_i64();
    let (Some(season), Some(episode)) = (row["season"].as_i64(), row["episode"].as_i64()) else {
        return addons::file_name(title, year, extension).ok();
    };
    let year = year
        .filter(|year| !title.contains(&year.to_string()))
        .map_or_else(String::new, |year| format!(" ({year})"));
    let title: String = title.chars().take(140).collect();
    addons::file_name(
        &format!("{title}{year} S{season:02}E{episode:02}"),
        None,
        extension,
    )
    .ok()
}

fn copyable(db: &Connection, id: i64, profile: i64) -> ApiResult<Value> {
    let row = playback::playback_row(db, id, profile)?;
    if row["kind"] != "video" || row["partial"].as_i64() == Some(1) {
        return Err(ApiError::bad(
            "Only complete films and episodes can be copied",
        ));
    }
    Ok(row)
}

async fn ticket(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    with_db(state, move |db, state| {
        if !may_copy(db, p)? {
            return Err(ApiError::forbidden(
                "This profile may not copy. The server's admin can allow it.",
            ));
        }
        let row = copyable(db, id, p.profile)?;
        let name = copy_name(&row)
            .filter(|name| addons::library_extension(name).is_some())
            .ok_or_else(|| ApiError::bad("This kind of file cannot be copied"))?;
        let exp = now_ms() / 1000 + TTL;
        Ok(Json(json!({
            "url": format!("/api/copy/{id}?exp={exp}&sig={}", state.auth.sign_copy(p, id, exp)),
            "name": name, "title": name.rsplit_once('.').map(|(stem, _)| stem),
        })))
    })
    .await
}

#[derive(Deserialize)]
struct Wanted {
    exp: i64,
    sig: String,
    block: u64,
}

async fn block(
    State(state): State<Shared>,
    Path(id): Path<i64>,
    Query(wanted): Query<Wanted>,
) -> ApiResult<Response> {
    let row = with_db(state.clone(), move |db, state| {
        if !state.auth.verify_copy(db, id, wanted.exp, &wanted.sig)? {
            return Err(ApiError::unauthorized());
        }
        // The profile may have lost the permission or the title since it got this link.
        let p = match crate::auth::link_of(&wanted.sig) {
            None => return copyable(db, id, 1),
            Some(link) => {
                crate::auth::link_principal(db, link)?.ok_or_else(ApiError::unauthorized)?
            }
        };
        if !may_copy(db, p)? {
            return Err(ApiError::forbidden("This profile may not copy"));
        }
        copyable(db, id, p.profile)
    })
    .await?;
    let path = std::path::PathBuf::from(row["path"].as_str().ok_or_else(ApiError::missing)?);
    let begin = wanted.block.checked_mul(BLOCK).ok_or_else(past_end)?;
    let (bytes, size, changed) =
        if let Some((source, key)) = crate::storage::webdav_media(&state, &path).await? {
            let size = row["size"].as_u64().ok_or_else(ApiError::missing)?;
            if begin >= size {
                return Err(past_end());
            }
            let length = BLOCK.min(size - begin);
            let gone = |_| ApiError::upstream("WebDAV file unavailable");
            let mut upstream = source
                .read(&key, begin, begin + length - 1, size)
                .await
                .map_err(gone)?;
            let mut bytes = Vec::with_capacity(length as usize);
            while let Some(chunk) = upstream.chunk().await.map_err(|e| gone(e.into()))? {
                bytes.extend_from_slice(&chunk);
                if bytes.len() as u64 > length {
                    break;
                }
            }
            if bytes.len() as u64 != length {
                return Err(ApiError::upstream("WebDAV file unavailable"));
            }
            (bytes, size, 0)
        } else {
            let (mut file, offset, size) = tokio::time::timeout(
                Duration::from_secs(5),
                crate::storage::open_media(state, &path),
            )
            .await
            .map_err(|_| ApiError::missing())??;
            if begin >= size {
                return Err(past_end());
            }
            let changed = file
                .metadata()
                .await
                .ok()
                .and_then(|meta| meta.modified().ok())
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |time| time.as_millis() as u64);
            let mut bytes = vec![0; BLOCK.min(size - begin) as usize];
            file.seek(std::io::SeekFrom::Start(offset + begin))
                .await
                .map_err(ApiError::internal)?;
            file.read_exact(&mut bytes)
                .await
                .map_err(ApiError::internal)?;
            (bytes, size, changed)
        };
    let (bytes, sum) = tokio::task::spawn_blocking(move || {
        let sum = hex::encode(Sha256::digest(&bytes));
        (bytes, sum)
    })
    .await
    .map_err(ApiError::internal)?;
    Ok((
        [
            ("content-type", "application/octet-stream".to_owned()),
            ("cache-control", "no-store".to_owned()),
            ("x-copy-version", format!("{size}-{changed}")),
            ("x-copy-sha256", sum),
        ],
        bytes,
    )
        .into_response())
}

fn past_end() -> ApiError {
    ApiError::bad("past the end of the file")
}

// The server that gets the file

fn trusted(db: &Connection) -> rusqlite::Result<Vec<String>> {
    Ok(setting(db, SERVERS)?
        .and_then(|list| serde_json::from_str(&list).ok())
        .unwrap_or_default())
}

async fn servers(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    library_only(p)?;
    with_db(state, |db, _| Ok(Json(json!(trusted(db)?)))).await
}

/// Keeps the listed servers and forgets the rest. A server is added with its first copy.
async fn set_servers(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Json(keep): Json<Vec<String>>,
) -> ApiResult {
    admin_only(p)?;
    with_db(state, move |db, _| {
        let mut list = trusted(db)?;
        list.retain(|origin| keep.contains(origin));
        set_setting(db, SERVERS, &json!(list).to_string())?;
        Ok(ok())
    })
    .await
}

/// Only the fixed path of a copy link, so this server cannot be made to ask for anything else.
fn copy_link(input: &str) -> ApiResult<(Url, String)> {
    static PATH: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"^/api/copy/[1-9][0-9]{0,15}$").unwrap());
    let mut url = network::http_url(input).map_err(ApiError::bad)?;
    let own = match url.host() {
        Some(Host::Domain(name)) => name.trim_end_matches('.').ends_with("localhost"),
        Some(Host::Ipv4(ip)) => ip.is_loopback() || ip.is_unspecified(),
        Some(Host::Ipv6(ip)) => ip.to_canonical().is_loopback() || ip.is_unspecified(),
        None => true,
    };
    if own && !cfg!(debug_assertions) {
        return Err(ApiError::bad(
            "That library's address works only on its own device. Share it on your network first.",
        ));
    }
    let find = |name: &str| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };
    let (Some(exp), Some(sig), true) = (find("exp"), find("sig"), PATH.is_match(url.path())) else {
        return Err(ApiError::bad("bad copy link"));
    };
    url.set_fragment(None);
    url.query_pairs_mut()
        .clear()
        .append_pair("exp", &exp)
        .append_pair("sig", &sig);
    let mut key = url.clone();
    key.set_query(None);
    Ok((url, key.into()))
}

async fn start(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Json(body): Json<Value>,
) -> ApiResult {
    library_only(p)?;
    if !state.capabilities.writable_media {
        return Err(ApiError::forbidden("This host cannot save to its library"));
    }
    let library = body["library"]
        .as_i64()
        .ok_or_else(|| ApiError::bad("choose a library"))?;
    let (url, key) = copy_link(body["url"].as_str().unwrap_or(""))?;
    let name = body["name"]
        .as_str()
        .and_then(scanner::upload_name)
        .filter(|name| addons::library_extension(name).is_some())
        .ok_or_else(|| ApiError::bad("The library cannot use this kind of file"))?;
    let origin = url.origin().ascii_serialization();
    let agreed = body["trust"] == true;
    let known = with_db(state.clone(), {
        let origin = origin.clone();
        move |db, _| {
            let mut list = trusted(db)?;
            if list.contains(&origin) {
                return Ok(true);
            }
            if !agreed {
                return Ok(false);
            }
            admin_only(p)?;
            list.push(origin);
            set_setting(db, SERVERS, &json!(list).to_string())?;
            Ok(true)
        }
    })
    .await?;
    if !known {
        return Ok(Json(json!({"trust": origin})));
    }
    let folder = scanner::stage(&state, library).await?.folder;
    addons::free_name(&folder, &name).await?;
    let copy = with_db(state.clone(), move |db, _| {
        // The same title again continues the copy that stopped.
        let old: Option<(i64, i64)> = db
            .query_row(
                "SELECT id, library FROM copies WHERE key = ?",
                [&key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((id, before)) = old {
            if before != library {
                return Err(ApiError::bad(
                    "A copy of this title to another library has not finished. Clear it first.",
                ));
            }
            db.execute(
                "UPDATE copies SET url = ? WHERE id = ?",
                params![url.as_str(), id],
            )?;
            return Ok(id);
        }
        db.execute(
            "INSERT INTO copies (key, url, name, library, folder) VALUES (?, ?, ?, ?, ?)",
            params![key, url.as_str(), name, library, folder.to_string_lossy()],
        )?;
        Ok(db.last_insert_rowid())
    })
    .await?;
    Ok(Json(json!({"id": queue(&state, copy).await?})))
}

struct Copy {
    url: Url,
    name: String,
    library: i64,
    folder: String,
    version: Option<String>,
}

async fn load(state: &Shared, id: i64) -> ApiResult<Copy> {
    with_db(state.clone(), move |db, _| {
        db.query_row(
            "SELECT url, name, library, folder, version FROM copies WHERE id = ?",
            [id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()?
        .and_then(|(url, name, library, folder, version)| {
            Some(Copy {
                url: Url::parse(&url).ok()?,
                name,
                library,
                folder,
                version,
            })
        })
        .ok_or_else(ApiError::missing)
    })
    .await
}

fn part(folder: &str, id: i64) -> std::path::PathBuf {
    FilePath::new(folder).join(format!(".copy-{id}.part"))
}

/// Adds a stored copy to the list of downloads.
pub async fn queue(state: &Shared, id: i64) -> ApiResult<u64> {
    let copy = load(state, id).await?;
    let title = copy.name.rsplit_once('.').map_or("", |(stem, _)| stem);
    let title = format!("{title} · {}", copy.url.host_str().unwrap_or(""));
    addons::queue(state, format!("copy{id}"), title, Some(id), {
        let state = state.clone();
        move |progress| async move { fetch(&state, id, &progress).await }
    })
}

/// Continues what a restart interrupted.
pub fn resume(state: &Shared) -> tokio::task::JoinHandle<()> {
    let state = state.clone();
    tokio::spawn(async move {
        if !state.capabilities.writable_media {
            return;
        }
        let list = with_db(state.clone(), |db, _| {
            Ok(rows(db, "SELECT id FROM copies ORDER BY id", [])?)
        })
        .await
        .unwrap_or_default();
        for id in list.iter().filter_map(|row| row["id"].as_i64()) {
            let _ = queue(&state, id).await;
        }
    })
}

/// Drops a copy that was cancelled or cleared, with the part that had arrived.
pub async fn forget(state: &Shared, id: i64) -> ApiResult<()> {
    let folder = load(state, id).await.map(|copy| copy.folder);
    with_db(state.clone(), move |db, _| {
        db.execute("DELETE FROM copies WHERE id = ?", [id])?;
        Ok(())
    })
    .await?;
    if let Ok(folder) = folder {
        let _ = tokio::fs::remove_file(part(&folder, id)).await;
    }
    Ok(())
}

enum Trouble {
    /// The connection or the other server. Trying again may help.
    Passing(&'static str),
    Final(&'static str),
    /// The file is not the one that this copy began with.
    Changed,
}

/// One checked block, with the size of the whole file and its version.
async fn get_block(
    client: &reqwest::Client,
    url: &Url,
    number: u64,
) -> Result<(Vec<u8>, u64, String), Trouble> {
    use Trouble::{Changed, Final, Passing};
    let mut url = url.clone();
    url.query_pairs_mut()
        .append_pair("block", &number.to_string());
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| Passing("this server could not reach it"))?;
    let status = response.status();
    if matches!(status.as_u16(), 401 | 403 | 404) {
        return Err(Final(REFUSED));
    }
    // The file is shorter than the part that is already here.
    if status == reqwest::StatusCode::BAD_REQUEST && number > 0 {
        return Err(Changed);
    }
    if status != reqwest::StatusCode::OK {
        return Err(Passing("it did not send the file"));
    }
    let header = |name: &str| {
        response
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    };
    let (Some(version), Some(sum)) = (header("x-copy-version"), header("x-copy-sha256")) else {
        return Err(Final("That address is not a Nerdflix server that can copy"));
    };
    let size: u64 = version
        .split_once('-')
        .filter(|_| version.len() <= 60)
        .and_then(|(size, _)| size.parse().ok())
        .ok_or(Final("The other server sent a bad answer"))?;
    let expected = number
        .checked_mul(BLOCK)
        .and_then(|begin| size.checked_sub(begin))
        .map(|left| left.min(BLOCK) as usize)
        .filter(|length| *length > 0)
        .ok_or(Final("The other server sent a bad answer"))?;
    let mut bytes = Vec::with_capacity(expected);
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() <= expected => {
                bytes.extend_from_slice(&chunk)
            }
            Ok(None) if bytes.len() == expected => break,
            _ => return Err(Passing("the connection was interrupted")),
        }
    }
    tokio::task::spawn_blocking(move || {
        (hex::encode(Sha256::digest(&bytes)) == sum).then_some((bytes, size, version))
    })
    .await
    .ok()
    .flatten()
    .ok_or(Passing("part of the file arrived damaged"))
}

fn size_of(version: &str) -> u64 {
    version
        .split_once('-')
        .and_then(|(size, _)| size.parse().ok())
        .unwrap_or(0)
}

const CHANGED: &str = "The file changed on the other server. Try again to copy the new one.";

async fn set_version(state: &Shared, id: i64, version: Option<String>) -> ApiResult<()> {
    with_db(state.clone(), move |db, _| {
        db.execute(
            "UPDATE copies SET version = ? WHERE id = ?",
            params![version, id],
        )?;
        Ok(())
    })
    .await
}

async fn fetch(state: &Shared, id: i64, progress: &Progress) -> Result<(), String> {
    let text = |error: ApiError| {
        let message = error.message();
        if message.is_empty() {
            "This copy no longer exists".to_owned()
        } else {
            message.to_owned()
        }
    };
    let write = |error: std::io::Error| format!("Could not write the file: {error}");
    let copy = load(state, id).await.map_err(text)?;
    let host = copy.url.host_str().unwrap_or("").to_owned();
    let origin = copy.url.origin().ascii_serialization();
    let folder = scanner::stage(state, copy.library)
        .await
        .map_err(text)?
        .folder;
    let folder_name = folder.to_string_lossy().into_owned();
    if folder_name != copy.folder {
        return Err("The library folder has changed. Clear this copy and start it again.".into());
    }
    let path = part(&folder_name, id);
    let forget_row = || {
        with_db(state.clone(), move |db, _| {
            db.execute("DELETE FROM copies WHERE id = ?", [id])?;
            Ok(())
        })
    };
    // The last run may have ended between naming the file and forgetting the copy.
    if let Some(version) = &copy.version
        && !tokio::fs::try_exists(&path).await.unwrap_or(true)
        && tokio::fs::metadata(folder.join(&copy.name))
            .await
            .is_ok_and(|file| file.len() == size_of(version))
    {
        return forget_row().await.map_err(text);
    }
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&path)
        .await
        .map_err(write)?;
    let mut version = copy.version;
    // Whole blocks were checked and reached the disk. Anything after them is fetched again.
    let mut done = match version {
        Some(_) => file.metadata().await.map_err(write)?.len() / BLOCK * BLOCK,
        None => 0,
    };
    file.set_len(done).await.map_err(write)?;
    file.seek(std::io::SeekFrom::Start(done))
        .await
        .map_err(write)?;
    let mut total = version.as_deref().map_or(0, size_of);
    let mut roomy = false;
    let mut client = None;
    let mut failures = 0_u32;
    loop {
        progress.total.store(total, Relaxed);
        progress.done.store(done, Relaxed);
        if total > 0 && done >= total {
            break;
        }
        let from = origin.clone();
        if !with_db(state.clone(), move |db, _| Ok(trusted(db)?.contains(&from)))
            .await
            .map_err(text)?
        {
            return Err(format!("This server may no longer copy from {host}"));
        }
        let answer = match &client {
            Some(client) => get_block(client, &copy.url, done / BLOCK).await,
            None => {
                match network::client_for(&copy.url, Some(&host), Duration::from_secs(20)).await {
                    Ok(new) => {
                        let answer = get_block(&new, &copy.url, done / BLOCK).await;
                        client = Some(new);
                        answer
                    }
                    Err(_) => Err(Trouble::Passing("this server could not reach it")),
                }
            }
        };
        let (bytes, size, found) = match answer {
            Ok(answer) => answer,
            Err(Trouble::Final(problem)) => return Err(problem.into()),
            Err(Trouble::Changed) => {
                set_version(state, id, None).await.map_err(text)?;
                return Err(CHANGED.into());
            }
            Err(Trouble::Passing(problem)) => {
                failures += 1;
                if failures > 6 {
                    return Err(format!(
                        "Copying from {host} stopped: {problem}. What has arrived is kept."
                    ));
                }
                client = None;
                if !cfg!(test) {
                    tokio::time::sleep(Duration::from_secs(1 << failures)).await;
                }
                continue;
            }
        };
        failures = 0;
        if version.as_ref() != Some(&found) {
            let changed = version.is_some();
            set_version(state, id, (!changed).then(|| found.clone()))
                .await
                .map_err(text)?;
            if changed {
                return Err(CHANGED.into());
            }
            version = Some(found);
            total = size;
        }
        if !roomy {
            let folder = folder.clone();
            let free = tokio::task::spawn_blocking(move || fs2::available_space(folder))
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or(u64::MAX);
            // Leaves 1 GB for everything else on the disk.
            if total > MAX_SAVE || total - done > free.saturating_sub(1 << 30) {
                return Err(FULL.into());
            }
            roomy = true;
        }
        file.write_all(&bytes).await.map_err(write)?;
        // Without this, a power cut could leave a gap that the next start takes for finished.
        // Syncing alone does not report a write that failed just before it.
        file.flush().await.map_err(write)?;
        file.sync_data().await.map_err(write)?;
        done += bytes.len() as u64;
    }
    drop(file);
    let part = tempfile::TempPath::try_from_path(path).map_err(write)?;
    scanner::place(part, folder, copy.name.clone(), true)
        .await
        .map_err(|_| "Could not add the file to the library".to_owned())?;
    forget_row().await.map_err(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_ones_the_scanner_reads_back() {
        let film = json!({"path": "/m/x.MKV", "title": "Heat", "year": 1995});
        assert_eq!(copy_name(&film).unwrap(), "Heat (1995).MKV");
        let episode =
            json!({"path": "/m/x.mkv", "title": "Show", "year": 2005, "season": 1, "episode": 2});
        assert_eq!(copy_name(&episode).unwrap(), "Show (2005) S01E02.mkv");
    }

    #[test]
    fn only_copy_links_are_followed() {
        let link = "http://192.0.2.1:8090/api/copy/5?exp=1&sig=a&next=b#c";
        let (url, key) = copy_link(link).unwrap();
        assert_eq!(url.as_str(), "http://192.0.2.1:8090/api/copy/5?exp=1&sig=a");
        assert_eq!(key, "http://192.0.2.1:8090/api/copy/5");
        for bad in [
            "http://192.0.2.1/api/copy/5",
            "http://192.0.2.1/admin?exp=1&sig=a",
            "http://192.0.2.1/api/copy/5/../../x?exp=1&sig=a",
            "http://user:pw@192.0.2.1/api/copy/5?exp=1&sig=a",
            "file:///api/copy/5?exp=1&sig=a",
        ] {
            assert!(copy_link(bad).is_err(), "{bad}");
        }
    }
}

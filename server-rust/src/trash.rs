//! Deleted titles wait here for 30 days. The files move into a hidden folder on the
//! same disk, so nothing is copied and a mistake can be undone.
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};

use axum::{
    Extension, Json,
    extract::{Path as RoutePath, State},
    http::{Method, StatusCode},
    routing::{delete, get, post},
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

use crate::{
    account::admin_only,
    auth::{Principal, now_ms},
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
};

pub const FOLDER: &str = ".nerdflix-trash";
const KEEP_MS: i64 = 30 * 86_400_000;

pub fn routes(api: &mut Api) {
    api.route("/trash", Method::GET, Access::Adults, get(list));
    api.route("/trash/{id}", Method::DELETE, Access::Adults, delete(purge));
    api.route(
        "/trash/{id}/restore",
        Method::POST,
        Access::Adults,
        post(restore),
    );
}

/// Library folders are scanned by several readers. None of them may look in here.
pub fn is_trash(path: &Path) -> bool {
    path.file_name().is_some_and(|name| name == FOLDER)
}

pub struct Trashed {
    dir: PathBuf,
    folder: PathBuf,
    names: Vec<String>,
}

impl Trashed {
    /// Moves one title into the trash. `bases` are the folders to try, best first: a
    /// library can contain other disks, and a rename only works within one disk.
    pub fn file(path: &Path, bases: &[PathBuf]) -> io::Result<Self> {
        let folder = path.parent().ok_or(io::ErrorKind::InvalidInput)?.to_owned();
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(io::ErrorKind::InvalidInput)?
            .to_owned();
        let mut result = Err(io::ErrorKind::NotFound.into());
        for base in bases {
            let dir = base
                .join(FOLDER)
                .join(hex::encode(rand::random::<[u8; 8]>()));
            result = fs::create_dir_all(&dir).and_then(|()| fs::rename(path, dir.join(&name)));
            if result.is_ok() {
                return Ok(Self {
                    dir,
                    folder,
                    names: vec![name],
                });
            }
            let _ = fs::remove_dir(&dir);
            let _ = fs::remove_dir(base.join(FOLDER));
        }
        result.map(|()| unreachable!())
    }

    pub fn add(&mut self, path: &Path) {
        if let Some(name) = path.file_name().and_then(|name| name.to_str())
            && fs::rename(path, self.dir.join(name)).is_ok()
        {
            self.names.push(name.to_owned());
        }
    }

    pub fn undo(&self) {
        for name in &self.names {
            let _ = fs::rename(self.dir.join(name), self.folder.join(name));
        }
        let _ = fs::remove_dir(&self.dir);
    }

    pub fn record(&self, db: &Connection, title: &str, size: i64) -> ApiResult<()> {
        let text = |path: &Path| {
            path.to_str()
                .map(str::to_owned)
                .ok_or_else(ApiError::missing)
        };
        db.execute(
            "INSERT INTO trash (title, folder, dir, names, size, deleted) VALUES (?,?,?,?,?,?)",
            params![
                title,
                text(&self.folder)?,
                text(&self.dir)?,
                json!(self.names).to_string(),
                size,
                now_ms()
            ],
        )?;
        Ok(())
    }
}

fn entry(db: &Connection, id: i64) -> ApiResult<(PathBuf, PathBuf, Vec<String>)> {
    let row = rows(db, "SELECT folder, dir, names FROM trash WHERE id=?", [id])?
        .pop()
        .ok_or_else(ApiError::missing)?;
    let path = |key: &str| PathBuf::from(row[key].as_str().unwrap_or(""));
    let names =
        serde_json::from_str(row["names"].as_str().unwrap_or("[]")).map_err(ApiError::internal)?;
    Ok((path("folder"), path("dir"), names))
}

async fn list(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    with_db(state, |db, _| {
        let mut items = rows(
            db,
            "SELECT id, title, size, deleted FROM trash ORDER BY deleted DESC, id DESC",
            [],
        )?;
        for item in &mut items {
            item["expires"] = json!(item["deleted"].as_i64().unwrap_or(0) + KEEP_MS);
        }
        Ok(Json(json!(items)))
    })
    .await
}

async fn restore(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    admin_only(p)?;
    {
        let _guard = state.scan_lock.lock().await;
        with_db(state.clone(), move |db, _| {
            let (folder, dir, names) = entry(db, id)?;
            if names.iter().any(|name| folder.join(name).exists()) {
                return Err(ApiError::conflict("a file with that name is already there"));
            }
            let unavailable =
                |_| ApiError::conflict("the file could not be moved back. Is its disk connected?");
            fs::create_dir_all(&folder).map_err(unavailable)?;
            // The first name is the title itself. A missing subtitle does not stop the restore.
            for (index, name) in names.iter().enumerate() {
                let moved = fs::rename(dir.join(name), folder.join(name));
                if index == 0 {
                    moved.map_err(unavailable)?;
                }
            }
            db.execute("DELETE FROM trash WHERE id=?", [id])?;
            let _ = fs::remove_dir_all(&dir);
            Ok(())
        })
        .await?;
    }
    crate::scanner::rescan(&state).await
}

fn erase(db: &Connection, id: i64) -> ApiResult<()> {
    let (_, dir, _) = entry(db, id)?;
    // Only ever remove a folder this module made.
    if dir.parent().is_some_and(is_trash) {
        match fs::remove_dir_all(&dir) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => {
                return Err(ApiError::conflict("the file could not be deleted"));
            }
            // Its disk may be disconnected. Keep the entry, so the file is not forgotten.
            Err(_) if !dir.ancestors().nth(2).is_some_and(Path::is_dir) => {
                return Err(ApiError::conflict("the disk of this file is not connected"));
            }
            _ => {}
        }
        let _ = dir.parent().map(fs::remove_dir);
    }
    db.execute("DELETE FROM trash WHERE id=?", [id])?;
    Ok(())
}

async fn purge(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult {
    admin_only(p)?;
    let _guard = state.scan_lock.lock().await;
    with_db(state.clone(), move |db, _| erase(db, id)).await?;
    Ok(ok())
}

async fn expire(state: &Shared, before: i64) {
    let _guard = state.scan_lock.lock().await;
    let _ = with_db(state.clone(), move |db, _| {
        for row in rows(db, "SELECT id FROM trash WHERE deleted < ?", [before])? {
            let _ = erase(db, row["id"].as_i64().unwrap_or(0));
        }
        Ok(())
    })
    .await;
}

pub fn worker(state: &Shared) -> tokio::task::JoinHandle<()> {
    let state = std::sync::Arc::downgrade(state);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(3600));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let Some(state) = state.upgrade() else { break };
            expire(&state, now_ms() - KEEP_MS).await;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_trashed_title_can_be_undone_or_expires_with_its_own_folder_only() {
        let work = tempfile::tempdir().unwrap();
        let state = crate::tests::app_state(&work);
        let film = work.path().join("Dune.mp4");
        let subtitle = work.path().join("Dune.en.srt");
        let bystander = work.path().join("Other.mp4");
        for file in [&film, &subtitle, &bystander] {
            fs::write(file, b"x").unwrap();
        }
        // The first base cannot be used, as on another disk.
        let bases = [bystander.clone(), work.path().to_owned()];
        let mut moved = Trashed::file(&film, &bases).unwrap();
        moved.add(&subtitle);
        assert!(!film.exists() && !subtitle.exists());
        moved.undo();
        assert!(film.exists() && subtitle.exists());

        let mut moved = Trashed::file(&film, &bases).unwrap();
        moved.add(&subtitle);
        moved.record(&state.db.lock().unwrap(), "Dune", 1).unwrap();
        let count = || {
            let db = state.db.lock().unwrap();
            rows(&db, "SELECT id FROM trash", []).unwrap().len()
        };
        expire(&state, now_ms() - KEEP_MS).await;
        assert!(count() == 1 && moved.dir.join("Dune.mp4").exists());
        expire(&state, now_ms() + 1).await;
        assert!(count() == 0 && !moved.dir.exists() && bystander.exists());
    }
}

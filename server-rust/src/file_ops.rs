use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
};

use axum::{
    Extension, Json,
    extract::{Path as RoutePath, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, post},
};
use rusqlite::params;
use serde_json::{Value, json};

use crate::{
    account::{admin_only, library_only},
    auth::Principal,
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
    metadata,
    scanner::{kind, library_dir},
    trash::Trashed,
};

pub fn routes(api: &mut Api) {
    api.route(
        "/media/{id}",
        Method::DELETE,
        Access::Adults,
        delete(remove),
    );
    api.route(
        "/media/{id}/rename",
        Method::POST,
        Access::Adults,
        post(rename),
    );
}

fn allowed(path: &Path, root: &Path) -> bool {
    dunce::canonicalize(path).is_ok_and(|path| path.starts_with(root) && path.is_file())
}

/// Files that go with `base`, never media itself. A longer title in the same folder
/// (`Dune.Part.Two.mp4` next to `Dune.mp4`), scanned or not, keeps its own files.
fn sidecars(dir: &Path, base: &str) -> Vec<fs::DirEntry> {
    let prefix = format!("{base}.");
    let mut found: Vec<_> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with(&prefix))
        })
        .collect();
    let others: Vec<_> = found
        .iter()
        .map(fs::DirEntry::path)
        .filter(|path| kind(path).is_some())
        .filter_map(|path| Some(format!("{}.", path.file_stem()?.to_str()?)))
        .filter(|other| *other != prefix)
        .collect();
    found.retain(|entry| {
        kind(&entry.path()).is_none()
            && entry
                .file_name()
                .to_str()
                .is_some_and(|name| !others.iter().any(|other| name.starts_with(other)))
    });
    found
}

async fn remove(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult<Response> {
    admin_only(p)?;
    let _guard = state.scan_lock.lock().await;
    let path = with_db(state.clone(), move |db, _| {
        rows(db, "SELECT path FROM media WHERE id=?", [id])?
            .pop()
            .and_then(|row| row["path"].as_str().map(PathBuf::from))
            .ok_or_else(|| ApiError::not_found("not found"))
    })
    .await?;
    let dir = path.parent().map(Path::to_owned);
    let allowed_root = if let Some(dir) = dir.as_ref().and_then(|dir| dir.to_str()) {
        library_dir(&state, dir).await.map(|(root, _)| root)
    } else {
        None
    };
    with_db(state.clone(), move |db, _| {
        let path_str = path
            .to_str()
            .ok_or_else(|| ApiError::bad("file is outside the media folders"))?;
        let current = rows(
            db,
            "SELECT title, size FROM media WHERE id=? AND path=?",
            params![id, path_str],
        )?
        .pop()
        .ok_or_else(|| ApiError::not_found("not found"))?;
        let mut trashed = None;
        if path.exists() {
            if allowed_root
                .as_deref()
                .is_none_or(|root| !allowed(&path, root))
            {
                return Err(ApiError::bad("file is outside the media folders"));
            }
            let mut bases: Vec<PathBuf> = db
                .prepare(
                    "SELECT path FROM libraries WHERE substr(?1,1,length(path)+1) IN (path || '/', path || char(92))
                     ORDER BY length(path) DESC",
                )?
                .query_map([path_str], |row| Ok(PathBuf::from(row.get::<_, String>(0)?)))?
                .collect::<Result<_, _>>()?;
            bases.extend(dir.clone());
            let mut moved = match Trashed::file(&path, &bases) {
                Ok(moved) => moved,
                Err(error) => {
                    return Ok((
                        StatusCode::CONFLICT,
                        Json(json!({"error":format!("could not delete the file: {error}")})),
                    )
                        .into_response());
                }
            };
            if let (Some(dir), Some(stem)) = (
                dir.as_ref(),
                path.file_stem().and_then(|stem| stem.to_str()),
            ) {
                for side in sidecars(dir, stem) {
                    let side = side.path();
                    let exists = db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM media WHERE path=?)",
                        [side.to_str()],
                        |row| row.get::<_, bool>(0),
                    )?;
                    if !exists {
                        moved.add(&side);
                    }
                }
            }
            trashed = Some(moved);
        }
        let mut forget = || -> ApiResult<()> {
            let tx = db.transaction()?;
            if let Some(trashed) = &trashed {
                let title = current["title"].as_str().unwrap_or("");
                trashed.record(&tx, title, current["size"].as_i64().unwrap_or(0))?;
            }
            tx.execute("DELETE FROM media WHERE id=?", [id])?;
            tx.execute("DELETE FROM media_fts WHERE rowid=?", [id])?;
            Ok(tx.commit()?)
        };
        if let Err(error) = forget() {
            if let Some(trashed) = &trashed {
                trashed.undo();
            }
            return Err(error);
        }
        Ok(ok().into_response())
    })
    .await
}

struct Step {
    id: i64,
    from: PathBuf,
    to: PathBuf,
    problem: Option<&'static str>,
}

fn plan(rows: &[Value], title: &str, year: Option<i64>) -> Vec<Step> {
    let title: String = title
        .chars()
        .map(|ch| {
            if ch.is_control() || "<>:\"/\\|?*".contains(ch) {
                ' '
            } else {
                ch
            }
        })
        .collect();
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let title = title.trim_end_matches(['.', ' ']);
    if title.is_empty() {
        return Vec::new();
    }
    let mut steps = Vec::new();
    let mut counts = HashMap::<PathBuf, usize>::new();
    for row in rows {
        let Some(from) = row["path"].as_str().map(PathBuf::from) else {
            continue;
        };
        let name = if let (Some(season), Some(episode)) =
            (row["season"].as_i64(), row["episode"].as_i64())
        {
            format!("{title} - S{season:02}E{episode:02}")
        } else if let Some(year) = year {
            format!("{title} ({year})")
        } else {
            title.to_owned()
        };
        let mut to = from.with_file_name(name);
        if let Some(ext) = from.extension() {
            let mut name = to.file_name().unwrap_or_default().to_os_string();
            name.push(".");
            name.push(ext);
            to.set_file_name(name);
        }
        *counts.entry(to.clone()).or_default() += 1;
        steps.push(Step {
            id: row["id"].as_i64().unwrap_or(0),
            from,
            to,
            problem: None,
        });
    }
    steps.retain(|step| step.from != step.to);
    for step in &mut steps {
        step.problem = if counts[&step.to] > 1 {
            Some("conflict")
        } else if step.to.exists() {
            Some("exists")
        } else if step
            .from
            .parent()
            .and_then(|dir| dir.metadata().ok())
            .is_none_or(|m| m.permissions().readonly())
        {
            Some("read-only")
        } else {
            None
        };
    }
    steps
}

fn relocate(from: &Path, to: &Path) -> io::Result<()> {
    fs::hard_link(from, to)?;
    if let Err(error) = fs::remove_file(from) {
        let _ = fs::remove_file(to);
        return Err(error);
    }
    Ok(())
}

async fn rename(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let match_id = body["tmdbId"]
        .as_i64()
        .filter(|id| *id > 0)
        .ok_or_else(|| ApiError::bad("bad tmdbId"))?;
    let (key, tv) = with_db(state.clone(), move |db, _| {
        let key = metadata::key(db)?
            .ok_or_else(|| ApiError::bad("No TMDB key. Add one in Settings, API keys."))?;
        let row = rows(db, "SELECT season FROM media WHERE id=?", [id])?
            .pop()
            .ok_or_else(ApiError::missing)?;
        Ok((key, !row["season"].is_null()))
    })
    .await?;
    let source = metadata::get_details(&key, tv, match_id).await?;
    let title = source["title"]
        .as_str()
        .or_else(|| source["name"].as_str())
        .unwrap_or("")
        .to_owned();
    let year = metadata::year(&source);
    rename_after_match(state, id, title, year, body["apply"] == true).await
}

async fn rename_after_match(
    state: Shared,
    id: i64,
    title: String,
    year: Option<i64>,
    apply: bool,
) -> ApiResult {
    let _guard = state.scan_lock.lock().await;
    let steps=with_db(state.clone(),move|db,_|{
        let members=rows(db,"SELECT m.id,m.path,m.season,m.episode FROM media m JOIN media anchor ON anchor.id=?
            WHERE m.kind='video' AND m.missing=0 AND m.show_key=anchor.show_key AND (m.season IS NOT NULL)=(anchor.season IS NOT NULL)
            AND m.year IS anchor.year",[id])?;
        Ok(plan(&members,&title,year))
    }).await?;
    if !apply {
        let rows: Vec<_> = steps
            .iter()
            .map(|step| {
                let mut row = json!({"id":step.id,"from":step.from,"to":step.to});
                if let Some(problem) = step.problem {
                    row["problem"] = json!(problem);
                }
                row
            })
            .collect();
        return Ok(Json(json!({"steps":rows})));
    }
    let mut applied = 0;
    let mut skipped = Vec::new();
    for step in steps {
        if let Some(problem) = step.problem {
            skipped.push(json!({"id":step.id,"reason":problem}));
            continue;
        }
        let root = if let Some(dir) = step.from.parent().and_then(|path| path.to_str()) {
            library_dir(&state, dir).await.map(|(root, _)| root)
        } else {
            None
        };
        let id = step.id;
        let result = with_db(state.clone(), move |db, _| {
            if root
                .as_deref()
                .is_none_or(|root| !allowed(&step.from, root))
            {
                return Ok(Some("file is outside the media folders".into()));
            }
            if let Err(error) = relocate(&step.from, &step.to) {
                return Ok(Some(error.to_string()));
            }
            let changed = db.execute(
                "UPDATE media SET path=? WHERE id=? AND path=?",
                params![step.to.to_str(), id, step.from.to_str()],
            );
            if !matches!(changed, Ok(1)) {
                let _ = relocate(&step.to, &step.from);
                return Ok(Some("could not update the library".into()));
            }
            if let (Some(dir), Some(old), Some(new)) = (
                step.from.parent(),
                step.from.file_stem().and_then(|v| v.to_str()),
                step.to.file_stem().and_then(|v| v.to_str()),
            ) {
                for entry in sidecars(dir, old) {
                    let name = entry.file_name();
                    let Some(name) = name.to_str() else {
                        continue;
                    };
                    let path = entry.path();
                    let is_media = db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM media WHERE path=?)",
                        [path.to_str()],
                        |row| row.get::<_, bool>(0),
                    )?;
                    if !is_media {
                        let _ = relocate(&path, &dir.join(format!("{new}{}", &name[old.len()..])));
                    }
                }
            }
            Ok(None::<String>)
        })
        .await?;
        if let Some(reason) = result {
            skipped.push(json!({"id":id,"reason":reason}));
        } else {
            applied += 1;
        }
    }
    Ok(Json(json!({"renamed":applied,"skipped":skipped})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidecars_leave_other_titles_alone() {
        let work = tempfile::tempdir().unwrap();
        for name in [
            "Dune.en.srt",
            "Dune.nfo",
            "Dune.Part.Two.2024.mp4",
            "Dune.Part.Two.2024.en.srt",
            "Dunes.srt",
        ] {
            fs::write(work.path().join(name), b"x").unwrap();
        }
        let names = || {
            let mut names: Vec<_> = sidecars(work.path(), "Dune")
                .iter()
                .map(|entry| entry.file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        };
        assert_eq!(names(), ["Dune.en.srt", "Dune.nfo"]);
        // Another copy of the same title is media too, so it is never a sidecar.
        fs::write(work.path().join("Dune.mkv"), b"x").unwrap();
        assert_eq!(names(), ["Dune.en.srt", "Dune.nfo"]);
    }

    #[tokio::test]
    async fn rename_preserves_indexed_siblings_and_restores_the_source_on_database_failure() {
        let work = tempfile::tempdir().unwrap();
        let state = crate::tests::app_state(&work);
        let source = work.path().join("test.mp4");
        let sibling = work.path().join("test.extra.mkv");
        let subtitle = work.path().join("test.en.srt");
        let target = work.path().join("The Film (2020).mp4");
        let target_subtitle = work.path().join("The Film (2020).en.srt");
        fs::write(&sibling, b"other movie").unwrap();
        fs::write(&subtitle, b"english subtitles").unwrap();
        {
            let db = state.db.lock().unwrap();
            db.execute("UPDATE media SET show_key='film' WHERE id=1", [])
                .unwrap();
            db.execute(
                "INSERT INTO media (id,path,title,kind,size,show_key) VALUES (2,?,'Other movie','video',11,'other')",
                [sibling.to_str().unwrap()],
            )
            .unwrap();
        }
        let rename =
            |apply| rename_after_match(state.clone(), 1, "The Film".into(), Some(2020), apply);
        let Json(preview) = rename(false).await.unwrap();
        assert_eq!(
            preview,
            json!({"steps":[{"id":1,"from":source,"to":target}]})
        );
        assert!(!target.exists());
        state.db.lock().unwrap().execute_batch(
            "CREATE TRIGGER fixture_rename_failure BEFORE UPDATE OF path ON media BEGIN SELECT RAISE(ABORT,'fixture write failed'); END",
        ).unwrap();
        let Json(failed) = rename(true).await.unwrap();
        assert_eq!(
            failed,
            json!({"renamed":0,"skipped":[{"id":1,"reason":"could not update the library"}]})
        );
        assert_eq!(fs::read(&source).unwrap(), b"0123456789");
        assert_eq!(fs::read(&subtitle).unwrap(), b"english subtitles");
        assert!(!target.exists());
        state
            .db
            .lock()
            .unwrap()
            .execute("DROP TRIGGER fixture_rename_failure", [])
            .unwrap();

        let Json(applied) = rename(true).await.unwrap();
        assert_eq!(applied, json!({"renamed":1,"skipped":[]}));
        assert_eq!(fs::read(&target).unwrap(), b"0123456789");
        assert_eq!(fs::read(&target_subtitle).unwrap(), b"english subtitles");
        assert_eq!(fs::read(&sibling).unwrap(), b"other movie");
        assert!(!source.exists() && !subtitle.exists());
        let db = state.db.lock().unwrap();
        let paths = rows(&db, "SELECT path FROM media ORDER BY id", []).unwrap();
        assert_eq!(paths, vec![json!({"path":target}), json!({"path":sibling})]);
    }
}

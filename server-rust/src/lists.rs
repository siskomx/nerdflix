use std::collections::HashSet;

use axum::{
    Extension, Json,
    extract::{Path, State},
    http::Method,
    routing::{delete, get, post, put},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use crate::{
    account::library_only,
    auth::{Principal, now_ms},
    catalog::items,
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Playlist,
    Collection,
}

impl Kind {
    fn tables(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Playlist => ("playlists", "playlist_items", "playlist_id"),
            Self::Collection => ("collections", "collection_items", "collection_id"),
        }
    }

    fn edit(self, principal: Principal) -> ApiResult<()> {
        if self == Self::Collection {
            library_only(principal)?;
        }
        Ok(())
    }

    fn head(self, db: &Connection, id: i64, profile: i64) -> ApiResult<Value> {
        let found = match self {
            Self::Playlist => rows(
                db,
                "SELECT id, name FROM playlists WHERE id = ? AND profile_id = ?",
                params![id, profile],
            ),
            Self::Collection => rows(db, "SELECT id, name FROM collections WHERE id = ?", [id]),
        }?;
        found.into_iter().next().ok_or_else(ApiError::missing)
    }

    fn visible_items(self, db: &Connection, id: i64, profile: i64) -> ApiResult<Vec<Value>> {
        let (_, members, key) = self.tables();
        items(
            db,
            profile,
            &format!(
                "AND m.id IN (SELECT media_id FROM {members} WHERE {key} = ?1)
            ORDER BY (SELECT pos FROM {members} WHERE {key} = ?1 AND media_id = m.id)"
            ),
            [id],
        )
    }
}

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile};
    for (root, kind) in [
        ("/playlists", Kind::Playlist),
        ("/collections", Kind::Collection),
    ] {
        let entry = format!("{root}/{{id}}");
        api.route(root, Method::GET, Profile, get(list).layer(Extension(kind)));
        api.route(
            root,
            Method::POST,
            Adults,
            post(create).layer(Extension(kind)),
        );
        api.route(
            &entry,
            Method::GET,
            Profile,
            get(detail).layer(Extension(kind)),
        );
        api.route(
            &entry,
            Method::PUT,
            Adults,
            put(rename).layer(Extension(kind)),
        );
        api.route(
            &entry,
            Method::DELETE,
            Adults,
            delete(remove).layer(Extension(kind)),
        );
        api.route(
            &format!("{entry}/items"),
            Method::POST,
            Adults,
            post(append).layer(Extension(kind)),
        );
        api.route(
            &format!("{entry}/items/{{mid}}"),
            Method::DELETE,
            Adults,
            delete(remove_item).layer(Extension(kind)),
        );
    }
    api.route("/playlists/{id}/order", Method::PUT, Adults, put(reorder));
}

fn name(body: Option<Json<Value>>) -> ApiResult<String> {
    body.and_then(|Json(body)| {
        body["name"]
            .as_str()
            .map(|s| s.trim().chars().take(80).collect::<String>())
    })
    .filter(|name| !name.is_empty())
    .ok_or_else(|| ApiError::bad("name required"))
}

fn ids(body: Option<Json<Value>>, max: usize) -> ApiResult<Vec<i64>> {
    body.and_then(|Json(body)| {
        let values = body["ids"].as_array()?;
        (values.len() <= max).then(|| values.iter().filter_map(Value::as_i64).collect())
    })
    .ok_or_else(|| ApiError::bad("expected {ids: [mediaId, ...]}"))
}

fn collection_name(db: &Connection, id: Option<i64>, name: &str) -> ApiResult<()> {
    let duplicate: Option<i64> = db
        .query_row(
            "SELECT id FROM collections WHERE name = ? AND (?2 IS NULL OR id <> ?2)",
            params![name, id],
            |row| row.get(0),
        )
        .optional()?;
    if duplicate.is_some() {
        return Err(ApiError::bad("a collection with that name exists"));
    }
    Ok(())
}

async fn list(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Extension(kind): Extension<Kind>,
) -> ApiResult {
    with_db(state, move |db, _| {
        if kind == Kind::Playlist {
            let playlists = rows(db, "SELECT p.id, p.name, (SELECT count(*) FROM playlist_items i WHERE i.playlist_id = p.id) AS count
                FROM playlists p WHERE p.profile_id = ? ORDER BY p.name COLLATE NOCASE", [p.profile])?;
            return Ok(Json(json!(playlists)));
        }
        let mut result = Vec::new();
        for mut collection in rows(db, "SELECT id, name FROM collections ORDER BY name COLLATE NOCASE", [])? {
            let mut items = kind.visible_items(db, collection["id"].as_i64().unwrap(), p.profile)?;
            if !items.is_empty() {
                collection["count"] = json!(items.len());
                items.truncate(20);
                collection["items"] = json!(items);
                result.push(collection);
            }
        }
        Ok(Json(json!(result)))
    }).await
}

async fn detail(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Extension(kind): Extension<Kind>,
    Path(id): Path<i64>,
) -> ApiResult {
    with_db(state, move |db, _| {
        let mut head = kind.head(db, id, p.profile)?;
        head["items"] = json!(kind.visible_items(db, id, p.profile)?);
        Ok(Json(head))
    })
    .await
}

async fn create(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Extension(kind): Extension<Kind>,
    body: Option<Json<Value>>,
) -> ApiResult {
    kind.edit(p)?;
    let name = name(body)?;
    with_db(state, move |db, _| {
        let id = match kind {
            Kind::Playlist => db
                .prepare("INSERT INTO playlists (profile_id, name, created_at) VALUES (?, ?, ?)")?
                .insert(params![p.profile, name, now_ms()])?,
            Kind::Collection => {
                collection_name(db, None, &name)?;
                db.prepare("INSERT INTO collections (name, created_at) VALUES (?, ?)")?
                    .insert(params![name, now_ms()])?
            }
        };
        Ok(Json(json!({ "id": id })))
    })
    .await
}

async fn rename(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Extension(kind): Extension<Kind>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    kind.edit(p)?;
    let name = name(body)?;
    with_db(state, move |db, _| {
        let changed = match kind {
            Kind::Playlist => db.execute(
                "UPDATE playlists SET name = ? WHERE id = ? AND profile_id = ?",
                params![name, id, p.profile],
            )?,
            Kind::Collection => {
                collection_name(db, Some(id), &name)?;
                db.execute(
                    "UPDATE collections SET name = ? WHERE id = ?",
                    params![name, id],
                )?
            }
        };
        if changed == 0 {
            return Err(ApiError::missing());
        }
        Ok(ok())
    })
    .await
}

async fn remove(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Extension(kind): Extension<Kind>,
    Path(id): Path<i64>,
) -> ApiResult {
    kind.edit(p)?;
    with_db(state, move |db, _| {
        let changed = match kind {
            Kind::Playlist => db.execute(
                "DELETE FROM playlists WHERE id = ? AND profile_id = ?",
                params![id, p.profile],
            )?,
            Kind::Collection => db.execute("DELETE FROM collections WHERE id = ?", [id])?,
        };
        if changed == 0 {
            return Err(ApiError::missing());
        }
        Ok(ok())
    })
    .await
}

async fn append(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Extension(kind): Extension<Kind>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    kind.edit(p)?;
    let ids = ids(body, 1000)?;
    with_db(state, move |db, _| {
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        kind.head(&tx, id, p.profile)?;
        let (_, members, key) = kind.tables();
        let start: i64 = tx.query_row(&format!("SELECT coalesce(max(pos), -1) FROM {members} WHERE {key} = ?"),
            [id], |row| row.get::<_, i64>(0))? + 1;
        let mut added = 0;
        {
            let mut stmt = tx.prepare(&format!(
                "INSERT OR IGNORE INTO {members} ({key}, media_id, pos) SELECT ?1, id, ?2 FROM media WHERE id = ?3"
            ))?;
            for media in ids {
                added += stmt.execute(params![id, start + added as i64, media])?;
            }
        }
        tx.commit()?;
        Ok(Json(json!({ "added": added })))
    }).await
}

async fn remove_item(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Extension(kind): Extension<Kind>,
    Path((id, media)): Path<(i64, i64)>,
) -> ApiResult {
    kind.edit(p)?;
    with_db(state, move |db, _| {
        let removed = match kind {
            Kind::Playlist => db.execute(
                "DELETE FROM playlist_items WHERE playlist_id = ? AND media_id = ? AND
                EXISTS (SELECT 1 FROM playlists WHERE id = playlist_id AND profile_id = ?)",
                params![id, media, p.profile],
            )?,
            Kind::Collection => db.execute(
                "DELETE FROM collection_items WHERE collection_id = ? AND media_id = ?",
                params![id, media],
            )?,
        };
        if removed == 0 {
            return Err(ApiError::missing());
        }
        Ok(ok())
    })
    .await
}

async fn reorder(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let order = ids(body, usize::MAX)?;
    with_db(state, move |db, _| {
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        Kind::Playlist.head(&tx, id, p.profile)?;
        let current: Vec<i64> = tx
            .prepare("SELECT media_id FROM playlist_items WHERE playlist_id = ? ORDER BY pos")?
            .query_map([id], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        let mut unwritten: HashSet<_> = current.iter().copied().collect();
        {
            let mut update = tx.prepare(
                "UPDATE playlist_items SET pos = ? WHERE playlist_id = ? AND media_id = ?",
            )?;
            for (pos, media) in order
                .into_iter()
                .chain(current)
                .filter(|id| unwritten.remove(id))
                .enumerate()
            {
                update.execute(params![pos as i64, id, media])?;
            }
        }
        tx.commit()?;
        Ok(ok())
    })
    .await
}

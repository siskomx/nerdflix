use std::{path::Path, time::Duration};

use nerdflix_library_core::live_selection::{category_matches, is_radio};
use rusqlite::{
    Connection, OptionalExtension, Params, TransactionBehavior, functions::FunctionFlags, params,
    types::ValueRef,
};
use serde_json::{Map, Value, json};

pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    let mut db = Connection::open(path)?;
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC;
    db.create_scalar_function("live_category_matches", 2, flags, |args| {
        let group: Option<String> = args.get(0)?;
        let category: String = args.get(1)?;
        Ok(group.is_some_and(|group| category_matches(&group, &category)))
    })?;
    db.create_scalar_function("live_is_radio", 1, flags, |args| {
        let group: Option<String> = args.get(0)?;
        Ok(group.as_deref().is_some_and(is_radio))
    })?;
    db.busy_timeout(Duration::from_secs(10))?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    migrate_categories(&mut db)?;
    db.pragma_update(None, "foreign_keys", true)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for table in ["progress", "watchlist"] {
        let columns = columns(&tx, table)?;
        if !columns.is_empty() && !columns.iter().any(|column| column == "profile_id") {
            tx.execute_batch(&format!("ALTER TABLE {table} RENAME TO {table}_old"))?;
        }
    }
    tx.execute_batch(include_str!("schema.sql"))?;
    for (table, fields) in [
        ("progress", "pos, duration, watched, updated"),
        ("watchlist", "added"),
    ] {
        let exists = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name = ?)",
            [format!("{table}_old")],
            |row| row.get::<_, bool>(0),
        )?;
        if exists {
            tx.execute_batch(&format!(
                "INSERT OR IGNORE INTO {table} (media_id, {fields})
                 SELECT media_id, {fields} FROM {table}_old;
                 DROP TABLE {table}_old"
            ))?;
        }
    }
    add_columns(
        &tx,
        "media",
        &[
            ("year", "INTEGER"),
            ("season", "INTEGER"),
            ("episode", "INTEGER"),
            ("show_key", "TEXT"),
            ("tmdb_id", "INTEGER"),
            ("poster", "TEXT"),
            ("backdrop", "TEXT"),
            ("overview", "TEXT"),
            ("tagline", "TEXT"),
            ("rating", "REAL"),
            ("votes", "INTEGER"),
            ("language", "TEXT"),
            ("certification", "TEXT"),
            ("collection", "TEXT"),
            ("genres", "TEXT"),
            ("meta", "TEXT"),
            ("lib_type", "TEXT"),
            ("taken", "INTEGER"),
            ("probed", "INTEGER NOT NULL DEFAULT 0"),
            ("duration", "REAL"),
            ("width", "INTEGER"),
            ("height", "INTEGER"),
            ("vcodec", "TEXT"),
            ("acodec", "TEXT"),
            ("container", "TEXT"),
            ("streams", "TEXT"),
            ("artist", "TEXT"),
            ("album", "TEXT"),
            ("track", "INTEGER"),
            ("gain", "REAL"),
            ("gain_src", "TEXT"),
            ("added_at", "INTEGER NOT NULL DEFAULT 0"),
            ("missing", "INTEGER NOT NULL DEFAULT 0"),
            ("partial", "INTEGER NOT NULL DEFAULT -1"),
        ],
    )?;
    add_columns(
        &tx,
        "profiles",
        &[
            ("avatar", "TEXT"),
            ("pin", "TEXT"),
            ("max_streams", "INTEGER"),
            ("max_height", "INTEGER"),
            ("hours_from", "INTEGER"),
            ("hours_to", "INTEGER"),
            ("library_ids", "TEXT"),
            ("daily_minutes", "INTEGER"),
            ("can_copy", "INTEGER NOT NULL DEFAULT 0"),
        ],
    )?;
    add_columns(
        &tx,
        "devices",
        &[
            ("profile_id", "INTEGER NOT NULL DEFAULT 1"),
            ("admin", "INTEGER NOT NULL DEFAULT 0"),
            ("invite_id", "INTEGER"),
            // One random key for a shared TV and every profile opened from it.
            ("shared", "TEXT"),
            // Signed in by switching profiles on a shared TV, not by pairing.
            ("opened", "INTEGER NOT NULL DEFAULT 0"),
        ],
    )?;
    add_columns(&tx, "libraries", &[("owner_profile", "INTEGER")])?;
    add_columns(&tx, "webvideo_sources", &[("manifest", "TEXT")])?;
    // Null until it is looked up, then 0 for a title that TMDB does not have.
    add_columns(
        &tx,
        "webvideo_items",
        &[("tmdb_id", "INTEGER"), ("info", "TEXT")],
    )?;
    add_columns(
        &tx,
        "live_sources",
        &[
            ("max_conn", "INTEGER"),
            ("epg_url", "TEXT"),
            ("content", "TEXT"),
            ("use_vpn", "INTEGER NOT NULL DEFAULT 0"),
            ("public_streams", "INTEGER NOT NULL DEFAULT 0"),
            ("refreshed_at", "INTEGER"),
        ],
    )?;
    add_columns(
        &tx,
        "live_channels",
        &[
            ("epg_id", "TEXT"),
            ("stream_url", "TEXT"),
            ("country", "TEXT"),
            ("lang", "TEXT"),
            ("health_ok", "INTEGER"),
            ("health_at", "INTEGER"),
            ("use_vpn", "INTEGER NOT NULL DEFAULT 0"),
        ],
    )?;
    migrate_live_vpn(&tx)?;
    add_columns(
        &tx,
        "podcast_progress",
        &[("updated", "INTEGER NOT NULL DEFAULT 0")],
    )?;
    add_columns(&tx, "recordings", &[("output_directory", "TEXT")])?;
    add_columns(
        &tx,
        "recording_rules",
        &[
            ("keep", "INTEGER"),
            ("pad_before", "INTEGER NOT NULL DEFAULT 0"),
            ("pad_after", "INTEGER NOT NULL DEFAULT 0"),
            ("delete_watched", "INTEGER NOT NULL DEFAULT 0"),
        ],
    )?;
    if setting(&tx, "categories_seeded")?.is_none() {
        for (name, kind) in [
            ("Movies", "video"),
            ("TV Shows", "video"),
            ("Anime", "video"),
            ("Documentaries", "video"),
            ("Music", "audio"),
            ("Books", "books"),
        ] {
            tx.execute(
                "INSERT OR IGNORE INTO categories (name, type) VALUES (?, ?)",
                params![name, kind],
            )?;
        }
        set_setting(&tx, "categories_seeded", "1")?;
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS media_show ON media(show_key, season, episode);
         CREATE INDEX IF NOT EXISTS media_title ON media(title);
         CREATE INDEX IF NOT EXISTS media_added ON media(added_at);",
    )?;
    // Rescans used to replace the titles and years from song tags. The next scan reads them again.
    if setting(&tx, "song_tags_reread")?.is_none() {
        tx.execute("UPDATE media SET probed = 0 WHERE kind = 'audio'", [])?;
        set_setting(&tx, "song_tags_reread", "1")?;
    }
    if setting(&tx, "devices_admin_migrated")?.is_none_or(|value| value.is_empty()) {
        tx.execute(
            "UPDATE devices SET admin = 1 WHERE admin = 0 AND profile_id = 1",
            [],
        )?;
        set_setting(&tx, "devices_admin_migrated", "1")?;
    }
    if setting(&tx, "agent_relay_key")?.is_none_or(|key| key.is_empty()) {
        set_setting(
            &tx,
            "agent_relay_key",
            &hex::encode(rand::random::<[u8; 32]>()),
        )?;
    }
    tx.commit()?;
    Ok(db)
}

fn migrate_live_vpn(db: &Connection) -> rusqlite::Result<()> {
    const KEY: &str = "live_vpn_migrated";
    if setting(db, KEY)?.is_some() {
        return Ok(());
    }
    for table in ["live_sources", "live_channels"] {
        if columns(db, table)?.iter().any(|column| column == "vpn") {
            // Earlier Rust builds defaulted use_vpn to zero without recording its origin.
            // Until an admin confirms a new source preference, keep any legacy VPN requirement.
            db.execute(
                &format!("UPDATE {table} SET use_vpn = 1 WHERE vpn <> 0 AND use_vpn = 0"),
                [],
            )?;
        }
    }
    set_setting(db, KEY, "1")
}

fn migrate_categories(db: &mut Connection) -> rusqlite::Result<()> {
    let ddl: Option<String> = db
        .query_row(
            "SELECT sql FROM sqlite_master WHERE name = 'categories'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if ddl.is_none_or(|ddl| ddl.contains("'photos'")) {
        return Ok(());
    }
    db.pragma_update(None, "foreign_keys", false)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE categories_new (
            id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
            type TEXT NOT NULL CHECK (type IN ('video','audio','books','photos','comics','musicvideos','homevideos','games'))
        );
        INSERT INTO categories_new SELECT id, name, type FROM categories;
        DROP TABLE categories;
        ALTER TABLE categories_new RENAME TO categories;"
    )?;
    tx.commit()
}

fn columns(db: &Connection, table: &str) -> rusqlite::Result<Vec<String>> {
    db.prepare(&format!("PRAGMA table_info({table})"))?
        .query_map([], |row| row.get(1))?
        .collect()
}

fn add_columns(db: &Connection, table: &str, fields: &[(&str, &str)]) -> rusqlite::Result<()> {
    let existing = columns(db, table)?;
    for (name, ty) in fields {
        if !existing.iter().any(|column| column == name) {
            db.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {name} {ty}"))?;
        }
    }
    Ok(())
}

pub fn setting(db: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    db.query_row("SELECT v FROM settings WHERE k = ?", [key], |row| {
        row.get(0)
    })
    .optional()
}

pub fn set_setting(db: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO settings (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        params![key, value],
    )?;
    Ok(())
}

pub fn rows(db: &Connection, sql: &str, params: impl Params) -> rusqlite::Result<Vec<Value>> {
    db.prepare(sql)?
        .query_map(params, |row| {
            let mut object = Map::new();
            for (i, name) in row.as_ref().column_names().into_iter().enumerate() {
                let value = match row.get_ref(i)? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(value) => json!(value),
                    ValueRef::Real(value) => json!(value),
                    ValueRef::Text(value) => json!(String::from_utf8_lossy(value)),
                    ValueRef::Blob(_) => {
                        return Err(rusqlite::Error::InvalidColumnType(
                            i,
                            name.into(),
                            rusqlite::types::Type::Blob,
                        ));
                    }
                };
                object.insert(name.into(), value);
            }
            Ok(Value::Object(object))
        })?
        .collect()
}

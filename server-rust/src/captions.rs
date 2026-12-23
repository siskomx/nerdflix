//! Subtitles added to a title: from a file, or found on OpenSubtitles with the owner's own account.
use std::time::Duration;

use axum::{
    Extension, Json,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::Method,
    routing::{delete, get, post, put},
};
use reqwest::header::HeaderMap;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use crate::db::{rows, set_setting, setting};
use crate::{
    account::{admin_only, library_only},
    admin::CLIENT,
    auth::{Principal, now_ms},
    http::{Access, Api, ApiError, ApiResult, Shared, ok, with_db},
    network,
    playback::playback_row,
};

/// Track numbers from here on are rows of this table. A file's own tracks stay far below.
pub const FIRST: i64 = 100_000;
const LIMIT: usize = 4 << 20;
const SERVICE: &str = "https://api.opensubtitles.com/api/v1";
const AGENT: &str = concat!("Nerdflix v", env!("CARGO_PKG_VERSION"));

pub fn routes(api: &mut Api) {
    use Access::Adults;
    api.route("/media/{id}/captions", Method::GET, Adults, get(search));
    api.route(
        "/media/{id}/captions",
        Method::POST,
        Adults,
        post(add).layer(DefaultBodyLimit::max(9 << 20)),
    );
    api.route(
        "/media/{id}/captions/{track}",
        Method::DELETE,
        Adults,
        delete(remove),
    );
    api.route("/captions/provider", Method::GET, Adults, get(provider));
    api.route(
        "/captions/provider",
        Method::PUT,
        Adults,
        put(save_provider),
    );
}

/// The added subtitles, in the form that a probed file lists its own.
pub fn tracks(db: &Connection, media: i64) -> rusqlite::Result<Vec<Value>> {
    let found = rows(
        db,
        "SELECT id, lang, title FROM captions WHERE media_id = ? ORDER BY id",
        [media],
    )?;
    Ok(found
        .iter()
        .map(|row| {
            json!({ "index": FIRST + row["id"].as_i64().unwrap_or(0), "codec": "webvtt", "text": true,
                "lang": row["lang"], "title": row["title"], "added": true })
        })
        .collect())
}

pub fn text(db: &Connection, media: i64, track: i64) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT vtt FROM captions WHERE media_id = ? AND id = ?",
        [media, track - FIRST],
        |row| row.get(0),
    )
    .optional()
}

/// "1:02:03,4" or "02:03.400" as WebVTT writes it.
fn timestamp(raw: &str) -> Option<String> {
    let (clock, fraction) = raw.trim().split_once([',', '.'])?;
    let mut parts = clock.split(':').rev().map(|part| part.parse::<u32>().ok());
    let (second, minute) = (parts.next()??, parts.next()??);
    let hour = parts.next().unwrap_or(Some(0))?;
    if second > 59 || minute > 59 || parts.next().is_some() {
        return None;
    }
    let digits: String = fraction
        .chars()
        .take(3)
        .chain("000".chars())
        .take(3)
        .collect();
    digits.parse::<u32>().ok()?;
    Some(format!("{hour:02}:{minute:02}:{second:02}.{digits}"))
}

/// Reads SubRip or WebVTT. Only times and text are kept, so nothing else reaches a player.
fn to_vtt(source: &str) -> Option<String> {
    let source = source.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let mut output = String::from("WEBVTT\n");
    let mut cues = 0;
    let mut lines = source.lines().peekable();
    while let Some(line) = lines.next() {
        let Some((start, rest)) = line.split_once("-->") else {
            continue;
        };
        let end = rest.split_whitespace().next().unwrap_or("");
        let (Some(start), Some(end)) = (timestamp(start), timestamp(end)) else {
            continue;
        };
        let mut cue = Vec::new();
        while let Some(text) = lines.next_if(|line| !line.trim().is_empty()) {
            cue.push(text.replace("-->", "→"));
        }
        if !cue.is_empty() {
            output.push_str(&format!("\n{start} --> {end}\n{}\n", cue.join("\n")));
            cues += 1;
        }
    }
    (cues > 0).then_some(output)
}

fn decode(bytes: &[u8]) -> String {
    // Older files are often Latin-1, where every byte is the character with that number.
    std::str::from_utf8(bytes).map_or_else(
        |_| bytes.iter().map(|byte| char::from(*byte)).collect(),
        str::to_owned,
    )
}

fn language(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::to_ascii_lowercase)
        .filter(|lang| (2..=8).contains(&lang.len()))
        .filter(|lang| lang.bytes().all(|ch| ch.is_ascii_lowercase() || ch == b'-'))
}

struct Account {
    key: String,
    user: String,
    password: String,
}

fn account(db: &Connection) -> ApiResult<Account> {
    let read = |name| Ok::<_, ApiError>(setting(db, name)?.unwrap_or_default());
    let account = Account {
        key: read("opensubtitles_key")?,
        user: read("opensubtitles_user")?,
        password: read("opensubtitles_password")?,
    };
    if account.key.is_empty() {
        return Err(ApiError::bad(
            "Add your OpenSubtitles API key in Settings first.",
        ));
    }
    Ok(account)
}

async fn provider(State(state): State<Shared>, Extension(p): Extension<Principal>) -> ApiResult {
    admin_only(p)?;
    with_db(state, |db, _| {
        Ok(Json(json!({
            "ready": account(db).is_ok(), "username": setting(db, "opensubtitles_user")?.unwrap_or_default(),
        })))
    })
    .await
}

async fn save_provider(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    admin_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let field = |name: &str| {
        body[name]
            .as_str()
            .map(|value| value.trim().to_owned())
            .filter(|value| value.len() <= 200 && !value.chars().any(char::is_control))
            .ok_or_else(|| ApiError::bad(format!("bad {name}")))
    };
    let (key, user, password) = (field("apiKey")?, field("username")?, field("password")?);
    with_db(state, move |db, _| {
        for (name, value) in [
            ("opensubtitles_key", key),
            ("opensubtitles_user", user),
            ("opensubtitles_password", password),
        ] {
            set_setting(db, name, &value)?;
        }
        Ok(ok())
    })
    .await
}

async fn answer(request: reqwest::RequestBuilder) -> ApiResult<Value> {
    let response = request
        .header("user-agent", AGENT)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|_| ApiError::upstream("OpenSubtitles is unavailable"))?;
    let status = response.status().as_u16();
    let body = response.json::<Value>().await.unwrap_or_default();
    match status {
        200..=299 => Ok(body),
        401 | 403 => Err(ApiError::upstream(
            "OpenSubtitles did not accept the key or sign-in",
        )),
        406 => Err(ApiError::upstream(
            "Your OpenSubtitles downloads for today are used up",
        )),
        429 => Err(ApiError::upstream(
            "OpenSubtitles is busy. Try again in a minute",
        )),
        _ => Err(ApiError::upstream(format!("OpenSubtitles error {status}"))),
    }
}

fn search_query(row: &Value, lang: &str) -> Vec<(&'static str, String)> {
    let mut query = vec![("languages", lang.to_owned())];
    let tmdb = row["tmdb_id"].as_i64().filter(|id| *id > 0);
    let show = !row["season"].is_null();
    if show {
        query.push(("season_number", row["season"].to_string()));
        query.push(("episode_number", row["episode"].to_string()));
    }
    match tmdb {
        Some(id) if show => query.push(("parent_tmdb_id", id.to_string())),
        Some(id) => query.push(("tmdb_id", id.to_string())),
        None => {
            query.push(("query", row["title"].as_str().unwrap_or("").to_lowercase()));
            if let Some(year) = row["year"].as_i64().filter(|_| !show) {
                query.push(("year", year.to_string()));
            }
        }
    }
    // The service redirects a query that is not in alphabetical order.
    query.sort();
    query
}

async fn search(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> ApiResult {
    library_only(p)?;
    let lang = language(&json!(query.get("lang").map_or("en", String::as_str)))
        .ok_or_else(|| ApiError::bad("bad language"))?;
    let (row, account) = with_db(state, move |db, _| {
        Ok((playback_row(db, id, p.profile)?, account(db)?))
    })
    .await?;
    let found = answer(
        CLIENT
            .get(format!("{SERVICE}/subtitles"))
            .header("api-key", account.key)
            .query(&search_query(&row, &lang)),
    )
    .await?;
    let list: Vec<_> = found["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let entry = &entry["attributes"];
            Some(json!({ "file": entry["files"][0]["file_id"].as_i64()?, "name": entry["release"],
                "lang": entry["language"], "downloads": entry["download_count"], "sdh": entry["hearing_impaired"] == true }))
        })
        .take(30)
        .collect();
    Ok(Json(json!(list)))
}

async fn fetch(account: Account, file: i64) -> ApiResult<Vec<u8>> {
    let post = |path: &str| {
        CLIENT
            .post(format!("{SERVICE}/{path}"))
            .header("api-key", &account.key)
            .header("accept", "application/json")
    };
    let mut request = post("download").json(&json!({ "file_id": file, "sub_format": "srt" }));
    if !account.user.is_empty() {
        let session = answer(
            post("login").json(&json!({ "username": account.user, "password": account.password })),
        )
        .await?;
        request = request.bearer_auth(session["token"].as_str().unwrap_or(""));
    }
    let offer = answer(request).await?;
    let url = offer["link"]
        .as_str()
        .and_then(|link| network::http_url(link).ok())
        .filter(network::host_is_public)
        .ok_or_else(|| ApiError::upstream("OpenSubtitles sent no file"))?;
    let failed = |_| ApiError::upstream("The subtitle download failed");
    let mut response = network::get_via(url, HeaderMap::new(), None, Duration::from_secs(20), None)
        .await
        .map_err(failed)?;
    if !response.status().is_success() {
        return Err(failed(""));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| failed(""))? {
        bytes.extend(chunk);
        if bytes.len() > LIMIT {
            return Err(ApiError::upstream("The subtitle file is too large"));
        }
    }
    Ok(bytes)
}

/// `{file}` downloads a search result. `{text}` stores the contents of an .srt or .vtt file.
async fn add(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(body)| body);
    let lang = language(&body["lang"]).ok_or_else(|| ApiError::bad("choose a language"))?;
    let name: String = body["name"]
        .as_str()
        .unwrap_or("")
        .chars()
        .filter(|ch| !ch.is_control())
        .take(80)
        .collect();
    let source = if let Some(file) = body["file"].as_i64() {
        let account = with_db(state.clone(), move |db, _| {
            playback_row(db, id, p.profile)?;
            account(db)
        })
        .await?;
        decode(&fetch(account, file).await?)
    } else {
        body["text"].as_str().unwrap_or("").to_owned()
    };
    if source.len() > LIMIT {
        return Err(ApiError::bad("the subtitle file is too large"));
    }
    let vtt = to_vtt(&source).ok_or_else(|| ApiError::bad("no subtitles found in this file"))?;
    with_db(state, move |db, _| {
        playback_row(db, id, p.profile)?;
        db.execute(
            "INSERT INTO captions (media_id, lang, title, vtt, created) VALUES (?, ?, ?, ?, ?)",
            params![id, lang, name, vtt, now_ms()],
        )?;
        Ok(Json(json!({ "index": FIRST + db.last_insert_rowid() })))
    })
    .await
}

async fn remove(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path((id, track)): Path<(i64, i64)>,
) -> ApiResult {
    library_only(p)?;
    with_db(state, move |db, _| {
        playback_row(db, id, p.profile)?;
        match db.execute(
            "DELETE FROM captions WHERE media_id = ? AND id = ?",
            [id, track - FIRST],
        )? {
            0 => Err(ApiError::missing()),
            _ => Ok(ok()),
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subrip_becomes_webvtt_without_its_extras() {
        let source = "\u{feff}1\r\n00:00:01,5 --> 00:00:02,000 X1:10\r\nHello\r\n<i>there</i>\r\n\r\n2\r\n01:02:03,004 --> 01:02:04,000\r\nBye\r\n";
        assert_eq!(
            to_vtt(source).unwrap(),
            "WEBVTT\n\n00:00:01.500 --> 00:00:02.000\nHello\n<i>there</i>\n\n01:02:03.004 --> 01:02:04.000\nBye\n"
        );
        let vtt = "WEBVTT\n\nSTYLE\n::cue{color:red}\n\n00:01.000 --> 00:02.000 line:0\nHi\n";
        assert_eq!(
            to_vtt(vtt).unwrap(),
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n"
        );
        assert_eq!(to_vtt("<html>not found</html>"), None);
        assert_eq!(decode(b"caf\xe9"), "café");
    }

    #[test]
    fn searches_use_the_match_and_sorted_keys() {
        let episode = json!({ "title": "Show", "season": 2, "episode": 3, "tmdb_id": 7 });
        let query = search_query(&episode, "es");
        assert_eq!(
            query.iter().map(|(key, _)| *key).collect::<Vec<_>>(),
            [
                "episode_number",
                "languages",
                "parent_tmdb_id",
                "season_number"
            ]
        );
        let film = json!({ "title": "The Film", "season": null, "year": 1999, "tmdb_id": null });
        assert_eq!(
            search_query(&film, "en"),
            [
                ("languages", "en".to_owned()),
                ("query", "the film".to_owned()),
                ("year", "1999".to_owned())
            ]
        );
    }
}

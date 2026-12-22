use std::{collections::HashMap, sync::LazyLock, time::Duration};

use axum::{
    Extension, Json,
    body::Body,
    extract::{Path, Query, State},
    http::{HeaderMap, Method, StatusCode},
    response::Response,
    routing::{delete, get, post, put},
};
use regex::Regex;
use roxmltree::Node;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};

use crate::{
    account::library_only,
    auth::{Principal, now_ms},
    catalog::clean_progress,
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, bearer, ok, with_db},
    network,
    playback::signed_url,
};

const POD_SIGN: i64 = 5_000_000_000;
static MARKUP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());
static DURATION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9]+(?::[0-9]+){0,2}(?:\.[0-9]+)?$").unwrap());

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile, Public};
    api.route("/podcasts", Method::GET, Profile, get(podcasts));
    api.route("/podcasts", Method::POST, Adults, post(add));
    api.route("/podcasts/{id}", Method::GET, Profile, get(podcast));
    api.route("/podcasts/{id}", Method::DELETE, Adults, delete(remove));
    api.route(
        "/podcasts/{id}/refresh",
        Method::POST,
        Adults,
        post(refresh),
    );
    api.route(
        "/podcasts/episodes/{id}/progress",
        Method::PUT,
        Profile,
        put(progress),
    );
    api.route(
        "/podcasts/episodes/{id}/audio",
        Method::GET,
        Public,
        get(audio),
    );
    api.route("/librivox", Method::GET, Profile, get(librivox));
}

struct Episode {
    guid: String,
    title: String,
    url: String,
    pub_at: i64,
    duration: Option<f64>,
    desc: String,
}
struct Feed {
    title: String,
    image: Option<String>,
    episodes: Vec<Episode>,
}

fn child<'a, 'input>(node: Node<'a, 'input>, name: &str) -> Option<Node<'a, 'input>> {
    node.children()
        .find(|child| child.tag_name().name().eq_ignore_ascii_case(name))
}

fn value<'a, 'input>(node: Node<'a, 'input>, name: &str) -> Option<&'a str> {
    child(node, name)?
        .text()
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn duration(value: &str) -> Option<f64> {
    if !DURATION.is_match(value) {
        return None;
    }
    let total = value.split(':').try_fold(0.0, |total, part| {
        Some(total * 60.0 + part.parse::<f64>().ok()?)
    })?;
    total.is_finite().then_some(total)
}

fn parse_feed(xml: &str) -> Result<Feed, &'static str> {
    let doc = roxmltree::Document::parse_with_options(
        xml,
        roxmltree::ParsingOptions {
            nodes_limit: 100_000,
            ..Default::default()
        },
    )
    .map_err(|_| "not an RSS feed")?;
    let channel = doc
        .descendants()
        .find(|node| node.has_tag_name("channel"))
        .ok_or("not an RSS feed")?;
    if child(channel, "item").is_none() {
        return Err("not an RSS feed");
    }
    let title = value(channel, "title").unwrap_or("Podcast").to_owned();
    let images = channel.children().filter(|node| node.has_tag_name("image"));
    let image = images
        .clone()
        .filter(|node| {
            node.tag_name().namespace().is_some_and(|namespace| {
                namespace.eq_ignore_ascii_case("http://www.itunes.com/dtds/podcast-1.0.dtd")
            })
        })
        .chain(images)
        .find_map(|node| {
            let image = node.attribute("href").or_else(|| value(node, "url"))?;
            network::http_url(image).ok().map(|_| image.to_owned())
        });
    let episodes = channel
        .children()
        .filter(|node| node.has_tag_name("item"))
        .filter_map(|node| {
            let url = child(node, "enclosure")?.attribute("url")?;
            network::http_url(url).ok()?;
            let pub_at = value(node, "pubDate")
                .and_then(|value| {
                    chrono::DateTime::parse_from_rfc2822(value)
                        .or_else(|_| chrono::DateTime::parse_from_rfc3339(value))
                        .ok()
                })
                .map_or(0, |date| date.timestamp_millis());
            let description: String = child(node, "description")
                .into_iter()
                .flat_map(|description| description.descendants())
                .filter(|part| part.is_text())
                .filter_map(|text| text.text())
                .collect();
            let desc = MARKUP
                .replace_all(description.trim(), "")
                .chars()
                .take(600)
                .collect();
            Some(Episode {
                guid: value(node, "guid").unwrap_or(url).to_owned(),
                title: value(node, "title").unwrap_or("Episode").into(),
                url: url.into(),
                pub_at,
                duration: value(node, "duration").and_then(duration),
                desc,
            })
        })
        .take(500)
        .collect();
    Ok(Feed {
        title,
        image,
        episodes,
    })
}

async fn fetch_feed(url: &str) -> Result<Feed, String> {
    let parsed = network::http_url(url)?;
    let response = network::get(parsed, HeaderMap::new(), None, Duration::from_secs(15)).await?;
    read_feed(response).await
}

async fn read_feed(response: reqwest::Response) -> Result<Feed, String> {
    if !response.status().is_success() {
        return Err(format!("feed answered {}", response.status().as_u16()));
    }
    let bytes = network::read(response, 10_000_000).await.map_err(|err| {
        if err == "response too large" {
            "feed too large"
        } else {
            err
        }
    })?;
    tokio::task::spawn_blocking(move || parse_feed(&String::from_utf8_lossy(&bytes)))
        .await
        .map_err(|_| "not an RSS feed")?
        .map_err(str::to_owned)
}

async fn store(state: Shared, url: String, feed: Feed) -> ApiResult<i64> {
    with_db(state, move |db,_| {
        let tx = db.transaction()?;
        let id: i64 = tx.query_row("INSERT INTO podcasts (url,title,image,refreshed_at) VALUES (?,?,?,?)
            ON CONFLICT(url) DO UPDATE SET title=excluded.title,image=excluded.image,refreshed_at=excluded.refreshed_at RETURNING id",
            params![url,feed.title,feed.image,now_ms()],|row|row.get(0))?;
        for e in feed.episodes {
            tx.execute("INSERT OR IGNORE INTO podcast_episodes (podcast_id,guid,title,url,pub,duration,desc) VALUES (?,?,?,?,?,?,?)",
                params![id,e.guid,e.title,e.url,e.pub_at,e.duration,e.desc])?;
        }
        tx.commit()?;
        Ok(id)
    }).await
}

async fn podcasts(State(state): State<Shared>) -> ApiResult {
    with_db(state, |db, _| {
        Ok(Json(json!(rows(
            db,
            "SELECT id,title,image FROM podcasts ORDER BY title COLLATE NOCASE",
            []
        )?)))
    })
    .await
}

async fn add(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    body: Option<Json<Value>>,
) -> ApiResult {
    library_only(p)?;
    let body = body.map_or(Value::Null, |Json(v)| v);
    let url = body["url"].as_str().unwrap_or("").trim();
    if url.len() > 1000
        || !(url.to_ascii_lowercase().starts_with("https://")
            || url.to_ascii_lowercase().starts_with("http://"))
    {
        return Err(ApiError::bad("expected an http(s) feed URL"));
    }
    let feed = fetch_feed(url).await.map_err(ApiError::bad)?;
    Ok(Json(json!({"id":store(state,url.into(),feed).await?})))
}

async fn refresh(State(state): State<Shared>, Path(id): Path<i64>) -> ApiResult {
    let url: String = with_db(state.clone(), move |db, _| {
        db.query_row("SELECT url FROM podcasts WHERE id=?", [id], |row| {
            row.get(0)
        })
        .optional()?
        .ok_or_else(ApiError::missing)
    })
    .await?;
    let feed = fetch_feed(&url).await.map_err(ApiError::upstream)?;
    store(state, url, feed).await?;
    Ok(ok())
}

async fn remove(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    library_only(p)?;
    with_db(state, move |db, _| {
        if db.execute("DELETE FROM podcasts WHERE id=?", [id])? == 0 {
            return Err(ApiError::missing());
        }
        Ok(ok())
    })
    .await
}

async fn podcast(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
) -> ApiResult {
    with_db(state,move |db,state| {
        let mut podcast=rows(db,"SELECT id,title,image,url LIKE 'https://librivox.org/%' AS book FROM podcasts WHERE id=?",[id])?
            .pop().ok_or_else(ApiError::missing)?;
        let order=if podcast["book"]==1{"e.id ASC"}else{"e.pub DESC,e.id DESC"};
        let mut episodes=rows(db,&format!("SELECT e.id,e.title,e.pub,e.duration,e.desc,pr.pos,pr.duration pdur FROM podcast_episodes e
            LEFT JOIN podcast_progress pr ON pr.episode_id=e.id AND pr.profile_id=? WHERE e.podcast_id=? ORDER BY {order} LIMIT 200"),
            params![p.profile,id])?;
        for e in &mut episodes {
            let id=e["id"].as_i64().unwrap();
            e["src"]=json!(signed_url(&state.auth,p,&format!("/api/podcasts/episodes/{id}/audio"),POD_SIGN+id,21600));
        }
        podcast["episodes"]=json!(episodes);
        Ok(Json(podcast))
    }).await
}

async fn progress(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Path(id): Path<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let (pos, duration) = clean_progress(&body)?;
    with_db(state,move|db,_| {
        let changed=db.execute("INSERT INTO podcast_progress (profile_id,episode_id,pos,duration,updated)
            SELECT ?1,id,?3,?4,?5 FROM podcast_episodes WHERE id=?2 ON CONFLICT(profile_id,episode_id) DO UPDATE
            SET pos=excluded.pos,duration=excluded.duration,updated=excluded.updated",params![p.profile,id,pos,duration,now_ms()])?;
        if changed==0 { return Err(ApiError::missing()); }
        Ok(ok())
    }).await
}

async fn audio(
    State(state): State<Shared>,
    Path(id): Path<i64>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let signature = query
        .get("exp")
        .and_then(|value| value.parse().ok())
        .zip(query.get("sig").cloned())
        .zip(POD_SIGN.checked_add(id));
    let token = bearer(&headers).to_owned();
    let url: String = with_db(state, move |db, state| {
        let signed = match &signature {
            Some(((exp, sig), id)) => state.auth.verify_stream(db, *id, *exp, sig)?,
            None => false,
        };
        if !signed && state.auth.authenticate(db, &token)?.is_none() {
            return Err(ApiError::unauthorized());
        }
        db.query_row("SELECT url FROM podcast_episodes WHERE id=?", [id], |row| {
            row.get(0)
        })
        .optional()?
        .ok_or_else(ApiError::missing)
    })
    .await?;
    let mut request = HeaderMap::new();
    if let Some(range) = headers.get("range") {
        request.insert("range", range.clone());
    }
    let upstream = network::get(
        network::http_url(&url).map_err(ApiError::upstream)?,
        request,
        None,
        Duration::from_secs(30),
    )
    .await
    .map_err(ApiError::upstream)?;
    audio_response(upstream)
}

fn audio_response(upstream: reqwest::Response) -> ApiResult<Response> {
    if upstream.status().as_u16() >= 400
        || matches!(
            upstream.status(),
            StatusCode::NO_CONTENT | StatusCode::RESET_CONTENT | StatusCode::NOT_MODIFIED
        )
    {
        return Err(ApiError::upstream("episode unavailable"));
    }
    let kind = upstream
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .filter(|v| {
            v.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
                .strip_prefix("audio/")
                .is_some_and(|sub| {
                    !sub.is_empty()
                        && sub
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b"_.+-".contains(&byte))
                })
        })
        .unwrap_or("application/octet-stream");
    let mut response = Response::builder()
        .status(if upstream.status() == StatusCode::PARTIAL_CONTENT {
            StatusCode::PARTIAL_CONTENT
        } else {
            StatusCode::OK
        })
        .header("content-type", kind)
        .header("content-security-policy", "sandbox; default-src 'none'");
    for key in ["content-length", "content-range", "accept-ranges"] {
        if let Some(value) = upstream.headers().get(key) {
            response = response.header(key, value);
        }
    }
    response
        .body(Body::from_stream(upstream.bytes_stream()))
        .map_err(ApiError::internal)
}

async fn librivox(Query(query): Query<HashMap<String, String>>) -> ApiResult {
    let q: String = query
        .get("q")
        .map_or("", |value| value.trim())
        .chars()
        .take(100)
        .collect();
    if q.is_empty() {
        return Ok(Json(json!([])));
    }
    let mut url = url::Url::parse("https://librivox.org/api/feed/audiobooks").unwrap();
    url.query_pairs_mut()
        .append_pair("format", "json")
        .append_pair("limit", "30")
        .append_pair("title", &format!("^{q}"));
    let error = || ApiError::upstream("LibriVox did not answer");
    let response = network::get(url, HeaderMap::new(), None, Duration::from_secs(15))
        .await
        .map_err(|_| error())?;
    if !response.status().is_success() {
        return Ok(Json(json!([])));
    }
    let bytes = network::read(response, 4 << 20)
        .await
        .map_err(|_| error())?;
    let content: Value = serde_json::from_slice(&bytes).map_err(|_| error())?;
    let result:Vec<_>=content["books"].as_array().into_iter().flatten().map(|book| {
        let author=book["authors"].as_array().into_iter().flatten().map(|row|
            format!("{} {}",row["first_name"].as_str().unwrap_or(""),row["last_name"].as_str().unwrap_or("")).trim().to_owned()
        ).collect::<Vec<_>>().join(", ");
        json!({"title":book["title"],"rss":book["url_rss"],"time":book["totaltime"].as_str().unwrap_or(""),"author":author})
    }).collect();
    Ok(Json(json!(result)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const INITIAL: &str = r#"<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
      <title>Fixture &amp; Sound</title>
      <image><url>https://example.invalid/rss.jpg</url></image>
      <itunes:image href="https://example.invalid/cover.jpg"/>
      <item><title>First &amp; foremost</title><guid>first</guid>
        <enclosure url="https://example.invalid/first.mp3"/>
        <pubDate>Mon, 12 Oct 2026 12:00:00 GMT</pubDate>
        <itunes:duration>1:02</itunes:duration>
        <description>Before <b>bold</b> and <![CDATA[<em>after</em>]]>.</description>
      </item>
      <item><title>Without an enclosure</title></item>
    </channel></rss>"#;

    #[test]
    fn rss_preserves_mixed_description_and_prefers_show_art() {
        let feed = parse_feed(INITIAL).unwrap();
        assert_eq!(feed.title, "Fixture & Sound");
        assert_eq!(feed.episodes.len(), 1);
        let episode = &feed.episodes[0];
        assert_eq!(episode.title, "First & foremost");
        assert_eq!(episode.desc, "Before bold and after.");
        assert_eq!(episode.duration, Some(62.0));
        assert_eq!(
            feed.image.as_deref(),
            Some("https://example.invalid/cover.jpg")
        );
    }

    #[tokio::test]
    async fn podcast_audio_preserves_ranges_and_rejects_upstream_errors() {
        use axum::response::IntoResponse;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let provider = format!("http://{}", listener.local_addr().unwrap());
        let upstream = axum::Router::new()
            .route(
                "/audio",
                get(|headers: HeaderMap| async move {
                    assert_eq!(headers["range"], "bytes=2-4");
                    Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header("content-type", "audio/mpeg")
                        .header("content-length", "3")
                        .header("content-range", "bytes 2-4/7")
                        .header("accept-ranges", "bytes")
                        .body(Body::from("cde"))
                        .unwrap()
                }),
            )
            .route(
                "/opaque",
                get(|| async { ([("content-type", "text/html")], "<p>not audio</p>") }),
            )
            .route(
                "/status/{code}",
                get(|Path(code): Path<u16>| async move { StatusCode::from_u16(code).unwrap() }),
            );
        let task = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        // The loopback fixture tests responses separately from the public URL policy.
        let fetch = |path: &str| client.get(format!("{provider}{path}"));
        let ranged = audio_response(
            fetch("/audio")
                .header("range", "bytes=2-4")
                .send()
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(ranged.status(), StatusCode::PARTIAL_CONTENT);
        for (header, value) in [
            ("content-type", "audio/mpeg"),
            ("content-length", "3"),
            ("content-range", "bytes 2-4/7"),
            ("accept-ranges", "bytes"),
            ("content-security-policy", "sandbox; default-src 'none'"),
        ] {
            assert_eq!(ranged.headers()[header], value);
        }
        assert_eq!(
            axum::body::to_bytes(ranged.into_body(), 3).await.unwrap(),
            "cde"
        );
        let opaque = audio_response(fetch("/opaque").send().await.unwrap()).unwrap();
        assert_eq!(opaque.headers()["content-type"], "application/octet-stream");
        for code in [204, 205, 304, 416, 503] {
            let received = fetch(&format!("/status/{code}")).send().await.unwrap();
            let error = audio_response(received).unwrap_err().into_response();
            assert_eq!(error.status(), StatusCode::BAD_GATEWAY);
            let body = axum::body::to_bytes(error.into_body(), 100).await.unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({"error": "episode unavailable"})
            );
        }
        task.abort();
    }

    #[tokio::test]
    async fn podcast_refresh_appends_episodes_and_preserves_progress() {
        use axum::Router;

        const UPDATED: &str = r#"<rss><channel><title>Updated title</title>
          <item><title>Duplicate</title><guid>first</guid>
            <enclosure url="https://example.invalid/duplicate.mp3"/></item>
          <item><title>Second</title>
            <enclosure url="https://example.invalid/second.mp3"/>
            <pubDate>Tue, 13 Oct 2026 12:00:00 GMT</pubDate></item>
        </channel></rss>"#;

        let work = tempfile::tempdir().unwrap();
        let state = crate::tests::app_state(&work);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let provider = format!("http://{}", listener.local_addr().unwrap());
        let upstream = Router::new()
            .route("/initial", get(|| async { INITIAL }))
            .route("/updated", get(|| async { UPDATED }))
            .route("/invalid", get(|| async { "<html>Unavailable</html>" }))
            .route(
                "/offline",
                get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
            );
        let task = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        // Exercise HTTP response handling on loopback independently of the public URL policy.
        let response = |path: &str| client.get(format!("{provider}{path}")).send();
        let url = "https://example.invalid/feed".to_owned();

        let feed = read_feed(response("/initial").await.unwrap())
            .await
            .unwrap();
        let podcast_id = store(state.clone(), url.clone(), feed).await.unwrap();
        let episode_id: i64 = state
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT id FROM podcast_episodes WHERE podcast_id=? AND guid='first'",
                [podcast_id],
                |row| row.get(0),
            )
            .unwrap();
        state.db.lock().unwrap().execute(
            "INSERT INTO podcast_progress (profile_id,episode_id,pos,duration) VALUES (1,?,12,62)",
            [episode_id],
        ).unwrap();

        for (path, message) in [
            ("/offline", "feed answered 503"),
            ("/invalid", "not an RSS feed"),
        ] {
            assert!(
                matches!(read_feed(response(path).await.unwrap()).await, Err(error) if error == message)
            );
        }
        assert_eq!(
            state
                .db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT title FROM podcasts WHERE id=?",
                    [podcast_id],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            "Fixture & Sound"
        );

        let feed = read_feed(response("/updated").await.unwrap())
            .await
            .unwrap();
        assert_eq!(store(state.clone(), url, feed).await.unwrap(), podcast_id);
        let db = state.db.lock().unwrap();
        assert_eq!(
            rows(
                &db,
                "SELECT title,image FROM podcasts WHERE id=?",
                [podcast_id]
            )
            .unwrap(),
            [json!({"title": "Updated title", "image": null}),]
        );
        let episodes = rows(
            &db,
            "SELECT e.title, e.guid, p.pos FROM podcast_episodes e
            LEFT JOIN podcast_progress p ON e.id=p.episode_id AND p.profile_id=1
            WHERE e.podcast_id=? ORDER BY e.pub DESC",
            [podcast_id],
        )
        .unwrap();
        assert_eq!(
            episodes,
            [
                json!({"title": "Second", "guid": "https://example.invalid/second.mp3", "pos": null}),
                json!({"title": "First & foremost", "guid": "first", "pos": 12.0}),
            ]
        );
        task.abort();
    }
}

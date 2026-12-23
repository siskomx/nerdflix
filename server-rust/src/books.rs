use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

use axum::{
    Extension, Json,
    extract::{Path as RoutePath, Query, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, put},
};
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use roxmltree::{Document, Node, ParsingOptions};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use zip::{ZipArchive, result::ZipError};

use crate::{
    auth::{Principal, now_ms},
    content::{category, private_libraries, private_response, url, verify},
    db::rows,
    http::{Access, Api, ApiError, ApiResult, Shared, local_file, ok, with_db},
};

const BOOK_SIGN: i64 = 1_000_000_000;
const MAX_MEMBER: u64 = 64 << 20;

pub fn routes(api: &mut Api) {
    use Access::{Adults, Profile, Public};
    api.route("/books", Method::GET, Adults, get(books));
    api.route("/books/{id}", Method::GET, Adults, get(book));
    api.route("/books/{id}/progress", Method::PUT, Adults, put(progress));
    api.route(
        "/bookfile/{id}/{exp}/{sig}/{*path}",
        Method::GET,
        Public,
        get(file),
    );
    api.route(
        "/continue/{type}/{id}",
        Method::DELETE,
        Profile,
        delete(dismiss),
    );
}

struct Epub {
    title: String,
    author: Option<String>,
    cover: Option<String>,
    spine: Vec<String>,
    toc: Vec<Value>,
}

fn zip(path: &Path) -> Result<ZipArchive<File>, ZipError> {
    let file = File::open(path)?;
    if file.metadata()?.len() >= u64::from(u32::MAX) {
        return Err(ZipError::InvalidArchive("EPUB exceeds 4 GiB".into()));
    }
    ZipArchive::new(file)
}

fn read_entry(
    zip: &mut ZipArchive<File>,
    name: &str,
    limit: u64,
) -> Result<Option<Vec<u8>>, ZipError> {
    let entry = match zip.by_name(name) {
        Ok(entry) => entry,
        Err(ZipError::FileNotFound) => return Ok(None),
        Err(error) => return Err(error),
    };
    if entry.is_dir() || entry.size() > limit {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    entry.take(limit + 1).read_to_end(&mut bytes)?;
    Ok((bytes.len() as u64 <= limit).then_some(bytes))
}

fn xml_entry(zip: &mut ZipArchive<File>, name: &str) -> Option<String> {
    String::from_utf8(read_entry(zip, name, 4 << 20).ok()??).ok()
}

fn xml(input: &str) -> Result<Document<'_>, roxmltree::Error> {
    Document::parse_with_options(
        input,
        ParsingOptions {
            allow_dtd: true,
            nodes_limit: 100_000,
            ..ParsingOptions::default()
        },
    )
}

fn text(node: Node) -> String {
    node.descendants()
        .filter(Node::is_text)
        .filter_map(|node| node.text())
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn member_path(document: &str, href: &str) -> Option<String> {
    let href = href.split('#').next()?;
    let href = percent_decode_str(href).decode_utf8().ok()?;
    if href.is_empty() || href.starts_with('/') || href.contains(['\\', ':', '\0']) {
        return None;
    }
    let base = document.rsplit_once('/').map_or("", |(base, _)| base);
    let mut parts: Vec<_> = base.split('/').filter(|part| !part.is_empty()).collect();
    for part in href.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            part => parts.push(part),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

fn epub_info(path: &Path) -> Option<Epub> {
    let mut archive = zip(path).ok()?;
    let container = xml_entry(&mut archive, "META-INF/container.xml")?;
    let container = xml(&container).ok()?;
    let package = container
        .descendants()
        .find(|node| node.has_tag_name("rootfile"))?
        .attribute("full-path")?;
    let opf = xml_entry(&mut archive, package)?;
    let opf = xml(&opf).ok()?;
    let metadata = |tag| {
        opf.descendants()
            .find(|node| node.has_tag_name(tag))
            .map(text)
            .filter(|value| !value.is_empty())
    };
    let title = metadata("title").unwrap_or_else(|| "Untitled".into());
    let author = metadata("creator");
    let manifest: Vec<_> = opf
        .descendants()
        .filter(|node| node.has_tag_name("item"))
        .filter_map(|node| {
            let id = node.attribute("id")?;
            let href = member_path(package, node.attribute("href")?)?;
            Some((
                id,
                href,
                node.attribute("media-type").unwrap_or(""),
                node.attribute("properties").unwrap_or(""),
            ))
        })
        .collect();
    let by_id: HashMap<_, _> = manifest
        .iter()
        .map(|(id, path, _, _)| (*id, path))
        .collect();
    let spine = opf
        .descendants()
        .filter(|node| node.has_tag_name("itemref"))
        .filter_map(|node| {
            let path = by_id.get(node.attribute("idref")?)?;
            archive
                .index_for_name(path)
                .is_some()
                .then(|| (*path).clone())
        })
        .collect();
    let with_property = |name| {
        manifest
            .iter()
            .find(|(_, _, _, props)| props.split_whitespace().any(|prop| prop == name))
    };
    let cover = with_property("cover-image")
        .map(|(_, path, _, _)| path.clone())
        .or_else(|| {
            let meta = opf.descendants().find(|node| {
                node.has_tag_name("meta") && node.attribute("name") == Some("cover")
            })?;
            by_id
                .get(meta.attribute("content")?)
                .map(|path| (*path).clone())
        });
    let mut toc = Vec::new();
    if let Some((_, path, _, _)) = with_property("nav") {
        if let Some(raw) = xml_entry(&mut archive, path)
            && let Ok(nav) = xml(&raw)
        {
            let root = nav
                .descendants()
                .find(|node| {
                    node.has_tag_name("nav")
                        && node
                            .attributes()
                            .any(|attr| attr.name() == "type" && attr.value() == "toc")
                })
                .unwrap_or(nav.root());
            for link in root.descendants().filter(|node| node.has_tag_name("a")) {
                if let Some(href) = link
                    .attribute("href")
                    .and_then(|href| member_path(path, href))
                {
                    toc.push(json!({ "title": text(link), "href": href }));
                }
            }
        }
    } else if let Some((_, path, _, _)) = manifest
        .iter()
        .find(|(_, _, kind, _)| *kind == "application/x-dtbncx+xml")
        && let Some(raw) = xml_entry(&mut archive, path)
        && let Ok(ncx) = xml(&raw)
    {
        for point in ncx
            .descendants()
            .filter(|node| node.has_tag_name("navPoint"))
        {
            let label = point
                .children()
                .find(|node| node.has_tag_name("navLabel"))
                .map(text)
                .unwrap_or_default();
            if let Some(href) = point
                .children()
                .find(|node| node.has_tag_name("content"))
                .and_then(|node| member_path(path, node.attribute("src")?))
            {
                toc.push(json!({ "title": label, "href": href }));
            }
        }
    }
    Some(Epub {
        title,
        author,
        cover,
        spine,
        toc,
    })
}

pub struct Scanned {
    path: String,
    title: String,
    author: Option<String>,
    format: String,
    cover: Option<String>,
    size: i64,
}

pub fn inventory(root: &Path) -> io::Result<Vec<Scanned>> {
    let mut dirs = vec![root.to_owned()];
    let mut books = Vec::new();
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let ty = entry.file_type()?;
            let path = entry.path();
            if ty.is_dir() {
                if !crate::trash::is_trash(&path) {
                    dirs.push(path);
                }
                continue;
            }
            if !ty.is_file() {
                continue;
            }
            let Some(path_str) = path.to_str() else {
                continue;
            };
            let format = path
                .extension()
                .and_then(|name| name.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !matches!(format.as_str(), "epub" | "pdf") {
                continue;
            }
            let info = (format == "epub").then(|| epub_info(&path)).flatten();
            let title = info
                .as_ref()
                .map(|info| info.title.clone())
                .unwrap_or_else(|| {
                    path.file_stem()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned()
                });
            let (author, cover) = info
                .map(|info| (info.author, info.cover))
                .unwrap_or_default();
            books.push(Scanned {
                path: path_str.into(),
                title,
                author,
                format,
                cover,
                size: entry.metadata()?.len() as i64,
            });
        }
    }
    books.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(books)
}

pub fn store(db: &mut Connection, prefix: &str, books: &[Scanned]) -> rusqlite::Result<()> {
    let tx = db.transaction()?;
    tx.execute(
        "UPDATE books SET missing = 1 WHERE substr(path, 1, length(?1)) = ?1",
        [prefix],
    )?;
    for book in books {
        tx.execute("INSERT INTO books (path,title,author,format,cover,size,added_at) VALUES (?,?,?,?,?,?,?)
            ON CONFLICT(path) DO UPDATE SET title=excluded.title,author=excluded.author,cover=excluded.cover,size=excluded.size,missing=0",
            params![book.path, book.title, book.author, book.format, book.cover, book.size, now_ms()])?;
    }
    tx.commit()
}

fn book_rows(
    db: &Connection,
    p: Principal,
    category: &str,
    id: Option<i64>,
) -> ApiResult<Vec<Value>> {
    let visible = private_libraries("b.path", p.profile);
    Ok(rows(db, &format!("SELECT b.id,b.path,b.title,b.author,b.format,b.cover,coalesce(p.pct,0) pct,p.loc
        FROM books b LEFT JOIN book_progress p ON p.book_id=b.id AND p.profile_id=?1 WHERE b.missing=0
        AND {visible} {category} AND (?2 IS NULL OR b.id=?2) ORDER BY lower(b.title)"), params![p.profile, id])?)
}

async fn books(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    Query(filter): Query<HashMap<String, String>>,
) -> ApiResult {
    with_db(state, move |db, state| {
        let result: Vec<_> = book_rows(db, p, &category("b.path", &filter), None)?.iter().map(|row| {
            let id = row["id"].as_i64().unwrap();
            let cover = row["cover"].as_str().map(|path| {
                let suffix = path.split('/').map(|part| utf8_percent_encode(part, NON_ALPHANUMERIC).to_string()).collect::<Vec<_>>().join("/");
                url(&state.auth, p, "bookfile", BOOK_SIGN, id, 21600, &format!("/{suffix}"))
            });
            json!({ "id": id, "title": row["title"], "author": row["author"], "format": row["format"], "pct": row["pct"], "cover": cover })
        }).collect();
        Ok(Json(json!(result)))
    }).await
}

async fn book(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
) -> ApiResult<Response> {
    let row = with_db(state.clone(), move |db, _| {
        book_rows(db, p, "", Some(id))?
            .pop()
            .ok_or_else(ApiError::missing)
    })
    .await?;
    let path = PathBuf::from(row["path"].as_str().ok_or_else(ApiError::missing)?);
    if !tokio::fs::try_exists(&path).await.unwrap_or(false) {
        return Err(ApiError::missing());
    }
    let base = url(&state.auth, p, "bookfile", BOOK_SIGN, id, 21600, "/");
    let mut result = json!({ "id": id, "title": row["title"], "author": row["author"], "format": row["format"], "pct": row["pct"],
        "loc": row["loc"], "base": base, "spine": [], "toc": [] });
    if row["format"] == "pdf" {
        result["file"] = json!(format!("{base}book.pdf"));
    } else {
        let Some(info) = tokio::task::spawn_blocking(move || epub_info(&path))
            .await
            .map_err(ApiError::internal)?
        else {
            return Ok((
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({ "error": "this epub cannot be read" })),
            )
                .into_response());
        };
        result["spine"] = json!(info.spine);
        result["toc"] = json!(info.toc);
    }
    Ok(Json(result).into_response())
}

async fn progress(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath(id): RoutePath<i64>,
    body: Option<Json<Value>>,
) -> ApiResult {
    let body = body.map_or(Value::Null, |Json(body)| body);
    let (Some(loc), Some(pct)) = (body["loc"].as_str(), body["pct"].as_f64()) else {
        return Err(ApiError::bad("loc and pct required"));
    };
    let loc: String = loc.chars().take(200).collect();
    with_db(state, move |db, _| {
        if book_rows(db, p, "", Some(id))?.is_empty() { return Err(ApiError::missing()); }
        db.execute("INSERT INTO book_progress (profile_id,book_id,loc,pct,updated) VALUES (?,?,?,?,?)
            ON CONFLICT(profile_id,book_id) DO UPDATE SET loc=excluded.loc,pct=excluded.pct,updated=excluded.updated",
            params![p.profile,id,loc,pct.clamp(0.0,1.0),now_ms()])?;
        Ok(ok())
    }).await
}

fn member_type(name: &str) -> &'static str {
    match name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "xhtml" => "application/xhtml+xml; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "jpeg" | "jpg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "pdf" => "application/pdf",
        "mp3" => "audio/mpeg",
        "aac" => "audio/aac",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "oga" | "ogg" | "opus" => "audio/ogg",
        "weba" => "audio/webm",
        "mp4" | "m4v" => "video/mp4",
        "ogv" => "video/ogg",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}

async fn file(
    State(state): State<Shared>,
    RoutePath((id, exp, sig, name)): RoutePath<(i64, i64, String, String)>,
) -> ApiResult<Response> {
    verify(&state, BOOK_SIGN, id, exp, &sig).await?;
    let (path, format): (String, String) = with_db(state, move |db, _| {
        db.query_row(
            "SELECT path,format FROM books WHERE id=? AND missing=0",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(ApiError::missing)
    })
    .await?;
    let path = PathBuf::from(path);
    if format == "pdf" {
        return Ok(private_response(
            local_file(&path, "application/pdf").await?,
        ));
    }
    if !tokio::fs::try_exists(&path).await.unwrap_or(false) {
        return Err(ApiError::missing());
    }
    if name
        .split('/')
        .any(|part| matches!(part, "" | "." | "..") || part.contains(['\\', '\0']))
    {
        return Err(ApiError::missing());
    }
    let kind = member_type(&name);
    let bytes =
        tokio::task::spawn_blocking(move || read_entry(&mut zip(&path)?, &name, MAX_MEMBER))
            .await
            .map_err(ApiError::internal)?;
    match bytes {
        Ok(Some(bytes)) => Ok(private_response(([
            ("content-type", kind),
            ("content-security-policy", "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'; sandbox allow-same-origin"),
        ], bytes).into_response())),
        Ok(None) => Err(ApiError::missing()),
        Err(_) => Ok(StatusCode::UNPROCESSABLE_ENTITY.into_response()),
    }
}

async fn dismiss(
    State(state): State<Shared>,
    Extension(p): Extension<Principal>,
    RoutePath((kind, id)): RoutePath<(String, i64)>,
) -> ApiResult {
    with_db(state, move |db, _| {
        let removed = match kind.as_str() {
            "book" => {
                let visible = private_libraries("b.path", p.profile);
                db.execute(
                    &format!("DELETE FROM book_progress WHERE profile_id=? AND book_id=?
                        AND EXISTS (SELECT 1 FROM books b WHERE b.id=book_progress.book_id AND {visible})"),
                    params![p.profile, id],
                )?
            }
            "podcast"
                if db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='podcast_progress')",
                    [],
                    |row| row.get::<_, bool>(0),
                )? =>
            {
                db.execute(
                    "DELETE FROM podcast_progress WHERE profile_id=? AND episode_id=?",
                    params![p.profile, id],
                )?
            }
            _ => return Err(ApiError::missing()),
        };
        if removed == 0 {
            return Err(ApiError::missing());
        }
        Ok(ok())
    })
    .await
}

pub fn continue_extras(db: &Connection, pid: i64) -> ApiResult<Vec<Value>> {
    let visible = private_libraries("b.path", pid);
    let mut extras = rows(db, &format!("SELECT 'book' type,b.id,b.title,coalesce(b.author,'Book') sub,'#/book/' || b.id href,p.pct,p.updated at
        FROM book_progress p JOIN books b ON b.id=p.book_id WHERE p.profile_id=? AND b.missing=0 AND p.pct>0 AND p.pct<0.98 AND {visible}
        ORDER BY p.updated DESC LIMIT 10"), [pid])?;
    let has_podcasts: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='podcast_progress')",
        [],
        |row| row.get(0),
    )?;
    if has_podcasts {
        extras.extend(rows(db, "SELECT 'podcast' type,e.id,e.title,p.title sub,'#/podcast/' || e.podcast_id href,
            CASE WHEN g.duration>0 THEN g.pos/g.duration ELSE 0 END pct,g.updated at FROM podcast_progress g
            JOIN podcast_episodes e ON e.id=g.episode_id JOIN podcasts p ON p.id=e.podcast_id
            WHERE g.profile_id=? AND g.pos>=10 AND (g.duration IS NULL OR g.duration<=0 OR g.pos<g.duration-30)
            ORDER BY g.updated DESC LIMIT 10", [pid])?);
        extras.sort_by_key(|row| std::cmp::Reverse(row["at"].as_i64()));
        extras.truncate(10);
    }
    Ok(extras)
}

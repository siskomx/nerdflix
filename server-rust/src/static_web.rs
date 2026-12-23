use std::{
    fs::Metadata,
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};

use axum::{
    Router,
    body::Body,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use percent_encoding::percent_decode_str;
use tower_http::services::ServeDir;

pub fn router(web: PathBuf) -> Router {
    Router::new()
        .fallback_service(ServeDir::new(&web))
        .layer(middleware::from_fn_with_state(web, revalidate))
}

async fn revalidate(State(web): State<PathBuf>, mut req: Request, next: Next) -> Response {
    let method = req.method().clone();
    let original = req.uri().clone();
    if !matches!(method, Method::GET | Method::HEAD) {
        return missing_asset(&method, &original);
    }

    let head = method == Method::HEAD;
    let headers = req.headers_mut();
    // Compression happens in the outer layer. Given "identity", ServeDir answers a missing
    // "/app.js.old" with "/app.js".
    headers.remove(header::ACCEPT_ENCODING);
    let if_match: Vec<_> = headers
        .get_all(header::IF_MATCH)
        .iter()
        .filter(|value| !value.is_empty())
        .cloned()
        .collect();
    let if_none_match: Vec<_> = headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .cloned()
        .collect();
    let reload = headers
        .get_all(header::CACHE_CONTROL)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|directive| directive.trim().eq_ignore_ascii_case("no-cache"));
    // Evaluate freshness with the rounded timestamp advertised in our response.
    let unmodified_since = headers
        .remove(header::IF_UNMODIFIED_SINCE)
        .as_ref()
        .and_then(http_date);
    let modified_since = headers
        .remove(header::IF_MODIFIED_SINCE)
        .filter(|_| !reload && if_none_match.is_empty())
        .as_ref()
        .and_then(http_date);

    if let Some(validator) = headers
        .get(header::IF_RANGE)
        .filter(|_| headers.contains_key(header::RANGE))
    {
        let fresh_range = if let Some(file) = validators(&web, original.path()).await {
            if let Some(value) = validator.to_str().ok().filter(|value| value.contains('"')) {
                // Fastify accepts its own weak tag here and checks the exact serialized tag.
                value.contains(&file.etag)
            } else {
                http_date(validator)
                    .is_some_and(|since| file.modified.timestamp() <= since.timestamp())
            }
        } else {
            false
        };
        if !fresh_range {
            headers.remove(header::RANGE);
        }
    }

    let mut response = next.run(req).await;
    match response.status() {
        StatusCode::OK | StatusCode::PARTIAL_CONTENT | StatusCode::RANGE_NOT_SATISFIABLE => {}
        StatusCode::NOT_FOUND | StatusCode::TEMPORARY_REDIRECT => {
            return missing_asset(&method, &original);
        }
        _ => return response,
    }
    let Some(file) = validators(&web, original.path()).await else {
        if response.status().is_success() {
            set_asset_headers(response.headers_mut(), None);
        }
        return response;
    };

    if (!if_match.is_empty() && !matches_tag(&if_match, &file.etag))
        || unmodified_since.is_some_and(|since| file.modified.timestamp() > since.timestamp())
    {
        return static_error(StatusCode::PRECONDITION_FAILED, head);
    }

    if (!reload && matches_tag(&if_none_match, &file.etag))
        || modified_since.is_some_and(|since| file.modified.timestamp() <= since.timestamp())
    {
        *response.status_mut() = StatusCode::NOT_MODIFIED;
        *response.body_mut() = Body::empty();
        for header in [
            header::CONTENT_TYPE,
            header::CONTENT_LENGTH,
            header::CONTENT_RANGE,
        ] {
            response.headers_mut().remove(header);
        }
        response
            .headers_mut()
            .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    }

    if response.status() == StatusCode::RANGE_NOT_SATISFIABLE {
        let mut error = static_error(StatusCode::RANGE_NOT_SATISFIABLE, head);
        if let Some(range) = response.headers().get(header::CONTENT_RANGE) {
            error
                .headers_mut()
                .insert(header::CONTENT_RANGE, range.clone());
        }
        return error;
    }

    let headers = response.headers_mut();
    set_asset_headers(headers, file.content_type);
    if let Ok(etag) = HeaderValue::from_str(&file.etag) {
        headers.insert(header::ETAG, etag);
    }
    let stamp = file.modified.format("%a, %d %b %Y %H:%M:%S GMT");
    if let Ok(value) = HeaderValue::from_str(&stamp.to_string()) {
        headers.insert(header::LAST_MODIFIED, value);
    }
    response
}

fn set_asset_headers(headers: &mut HeaderMap, content_type: Option<&str>) {
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    let Some(header) = headers.get_mut(header::CONTENT_TYPE) else {
        return;
    };
    let mime = match content_type.or_else(|| header.to_str().ok()) {
        Some("text/javascript") => "application/javascript",
        Some(mime) => mime,
        None => return,
    };
    let value = if mime.starts_with("text/")
        || matches!(mime, "application/javascript" | "application/json")
    {
        HeaderValue::from_str(&format!("{mime}; charset=utf-8"))
    } else {
        HeaderValue::from_str(mime)
    };
    if let Ok(value) = value {
        *header = value;
    }
}

fn asset_content_type(path: &Path) -> Option<&'static str> {
    // Fastify and ServeDir use different MIME databases. Keep the reference
    // type for browser assets and media formats where the defaults differ.
    Some(
        match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "map" => "application/json",
            "manifest" => "text/cache-manifest",
            "xml" => "application/xml",
            "ico" => "image/vnd.microsoft.icon",
            "woff" => "font/woff",
            "otf" => "font/otf",
            "m4a" => "audio/mp4",
            "m3u8" => "application/vnd.apple.mpegurl",
            "ts" => "video/mp2t",
            "flac" => "audio/x-flac",
            _ => return None,
        },
    )
}

fn missing_asset(method: &Method, uri: &Uri) -> Response {
    let message = format!("Route {method}:{uri} not found");
    let escaped = serde_json::to_string(&message).expect("a string serializes to JSON");
    let body = format!(r#"{{"message":{escaped},"error":"Not Found","statusCode":404}}"#);
    json_response(StatusCode::NOT_FOUND, method == Method::HEAD, body)
}

fn http_date(value: &HeaderValue) -> Option<DateTime<Utc>> {
    Some(DateTime::from(
        httpdate::parse_http_date(value.to_str().ok()?).ok()?,
    ))
}

fn matches_tag(values: &[HeaderValue], weak_etag: &str) -> bool {
    let opaque = weak_etag.strip_prefix("W/").unwrap_or(weak_etag);
    values
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(',').map(str::trim))
        .any(|tag| tag == "*" || tag == weak_etag || tag == opaque)
}

fn static_error(status: StatusCode, head: bool) -> Response {
    let reason = status.canonical_reason().unwrap_or_default();
    let json = format!(
        r#"{{"statusCode":{},"error":"{reason}","message":"{reason}"}}"#,
        status.as_u16()
    );
    json_response(status, head, json)
}

fn json_response(status: StatusCode, head: bool, json: String) -> Response {
    let headers = [
        (
            header::CONTENT_TYPE,
            "application/json; charset=utf-8".to_owned(),
        ),
        (header::CONTENT_LENGTH, json.len().to_string()),
    ];
    (
        status,
        headers,
        if head {
            Body::empty()
        } else {
            Body::from(json)
        },
    )
        .into_response()
}

struct Validators {
    etag: String,
    modified: DateTime<Utc>,
    content_type: Option<&'static str>,
}

async fn validators(web: &Path, path: &str) -> Option<Validators> {
    let (metadata, path) = asset_file(web, path).await?;
    let modified = metadata.modified().ok()?;
    let as_millis = |elapsed: std::time::Duration| {
        elapsed.as_secs() as f64 * 1_000.0 + f64::from(elapsed.subsec_nanos()) / 1_000_000.0
    };
    let millis = modified
        .duration_since(UNIX_EPOCH)
        .map_or_else(|earlier| -as_millis(earlier.duration()), as_millis);
    // Node rounds the filesystem timestamp to the nearest millisecond, with ties toward +infinity.
    let lower = millis.floor();
    let millis = (if millis - lower >= 0.5 {
        lower + 1.0
    } else {
        lower
    }) as i64;
    let modified = DateTime::from_timestamp_millis(millis)?;
    let sign = if millis < 0 { "-" } else { "" };
    let etag = format!(
        r#"W/"{:x}-{sign}{:x}""#,
        metadata.len(),
        millis.unsigned_abs()
    );
    Some(Validators {
        etag,
        modified,
        content_type: asset_content_type(&path),
    })
}

async fn asset_file(web: &Path, uri_path: &str) -> Option<(Metadata, PathBuf)> {
    // Use the same relative-path rules as ServeDir, including directory index requests.
    let decoded = percent_decode_str(uri_path.trim_start_matches('/'))
        .decode_utf8()
        .ok()?;
    let relative = Path::new(decoded.as_ref());
    if !relative.components().all(|part| match part {
        Component::Normal(name) => Path::new(name)
            .components()
            .all(|part| matches!(part, Component::Normal(_))),
        Component::CurDir => true,
        _ => false,
    }) {
        return None;
    }
    let mut path = web.join(relative);
    let mut metadata = tokio::fs::metadata(&path).await.ok()?;
    if metadata.is_dir() && uri_path.ends_with('/') {
        path.push("index.html");
        metadata = tokio::fs::metadata(&path).await.ok()?;
    }
    metadata.is_file().then_some((metadata, path))
}

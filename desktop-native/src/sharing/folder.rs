use std::{
    ffi::OsStr,
    path::{Component, Path, PathBuf},
};

use anyhow::{Result, anyhow, ensure};
use nerdflix_client::AgentJob;
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use reqwest::Body;
use serde::Deserialize;
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncSeekExt, SeekFrom},
};
use tokio_util::io::ReaderStream;

use super::{Meta, Reply};

#[derive(Deserialize)]
pub struct Folder {
    name: String,
    dir: PathBuf,
}

pub async fn serve(folders: &[Folder], job: &AgentJob) -> Reply {
    serve_inner(folders, job)
        .await
        .unwrap_or_else(|_| Reply::bytes(404, "text/plain", "not found"))
}

fn decode(component: &str) -> Result<String> {
    let mut escapes = component.split('%');
    escapes.next();
    ensure!(escapes.all(|escape| {
        escape
            .as_bytes()
            .get(..2)
            .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
    }));
    let decoded = percent_decode_str(component).decode_utf8()?.into_owned();
    ensure!(!decoded.starts_with('.') && !decoded.contains(['/', '\\', '\0']));
    if !decoded.is_empty() {
        let mut components = Path::new(&decoded).components();
        ensure!(
            matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
        );
        #[cfg(windows)]
        ensure!(!decoded.contains(':') && !decoded.ends_with(['.', ' ']));
    }
    Ok(decoded)
}

async fn serve_inner(folders: &[Folder], job: &AgentJob) -> Result<Reply> {
    let mut parts = job
        .path
        .strip_prefix("/fs/")
        .ok_or_else(|| anyhow!("invalid path"))?
        .split('/');
    let first = parts.next().unwrap_or_default();
    if first == "index.json" {
        let names = folders
            .iter()
            .map(|folder| &folder.name)
            .collect::<Vec<_>>();
        return Ok(Reply::bytes(
            200,
            "application/json",
            serde_json::to_vec(&names)?,
        ));
    }
    let name = decode(first)?;
    let folder = folders
        .iter()
        .find(|folder| folder.name == name)
        .ok_or_else(|| anyhow!("unknown folder"))?;
    let root = fs::canonicalize(&folder.dir).await?;
    let mut path = root.clone();
    for part in parts {
        path.push(decode(part)?);
    }
    let path = fs::canonicalize(path).await?;
    ensure!(path.starts_with(&root));
    let info = fs::metadata(&path).await?;
    let modified = info.modified().ok().map(httpdate::fmt_http_date);
    if info.is_dir() {
        let mut entries = fs::read_dir(path).await?;
        let mut links = Vec::new();
        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name().to_string_lossy().into_owned();
            let kind = entry.file_type().await?;
            if name.starts_with('.') || !(kind.is_file() || kind.is_dir()) {
                continue;
            }
            let href = utf8_percent_encode(&name, NON_ALPHANUMERIC);
            let title = name
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
                .replace('"', "&quot;");
            let slash = if kind.is_dir() { "/" } else { "" };
            links.push(format!(r#"<a href="{href}{slash}">{title}{slash}</a><br>"#));
        }
        links.sort();
        let mut listing = Reply::bytes(
            200,
            "text/html; charset=utf-8",
            format!("<html><body>{}</body></html>", links.concat()),
        );
        listing.meta.modified = modified;
        return Ok(listing);
    }
    ensure!(info.is_file());
    let size = info.len();
    let interval = range(job.range.as_deref(), size);
    let (status, offset, length, content_range) = match interval {
        Ok(Some((start, end))) => (
            206,
            start,
            end - start + 1,
            Some(format!("bytes {start}-{end}/{size}")),
        ),
        Ok(None) => (200, 0, size, None),
        Err(()) => {
            let mut reply = Reply::bytes(416, "text/plain", "bad range");
            reply.meta.range = Some(format!("bytes */{size}"));
            return Ok(reply);
        }
    };
    let body = if job.method == "HEAD" || length == 0 {
        Body::from(Vec::new())
    } else {
        let mut file = fs::File::open(&path).await?;
        file.seek(SeekFrom::Start(offset)).await?;
        let limit = file.take(length);
        if length <= 1 << 20 {
            let mut bytes = Vec::with_capacity(length as usize);
            let mut limit = limit;
            limit.read_to_end(&mut bytes).await?;
            ensure!(bytes.len() as u64 == length);
            bytes.into()
        } else {
            Body::wrap_stream(ReaderStream::new(limit))
        }
    };
    Ok(Reply {
        status,
        body,
        content_type: mime(&path),
        meta: Meta {
            length: Some(length),
            modified,
            range: content_range,
        },
    })
}

fn range(header: Option<&str>, size: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some((start, end)) = header
        .and_then(|value| value.strip_prefix("bytes="))
        .and_then(|value| value.split_once('-'))
    else {
        return Ok(None);
    };
    if size == 0
        || (start.is_empty() && end.is_empty())
        || !start.bytes().chain(end.bytes()).all(|b| b.is_ascii_digit())
    {
        return Ok(None);
    }
    // Match an unsatisfiable integer offset even if it overflows a machine word.
    let number = |text: &str| text.parse::<u64>().unwrap_or(u64::MAX);
    let (start, end) = if start.is_empty() {
        (size.saturating_sub(number(end)), size - 1)
    } else {
        (
            number(start),
            if end.is_empty() {
                size - 1
            } else {
                number(end).min(size - 1)
            },
        )
    };
    if start > end {
        return Err(());
    }
    Ok(Some((start, end)))
}

fn mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(OsStr::to_str)
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "mp4" | "m4v" => "video/mp4",
        "mkv" => "video/x-matroska",
        "webm" => "video/webm",
        "avi" => "video/x-msvideo",
        "mov" => "video/quicktime",
        "ts" => "video/mp2t",
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "m4a" => "audio/mp4",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "srt" => "application/x-subrip",
        "vtt" => "text/vtt",
        "jpg" => "image/jpeg",
        "png" => "image/png",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn shares_only_selected_paths_and_honors_head_ranges() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("media");
        fs::create_dir(&dir).await.unwrap();
        fs::write(dir.join("my clip.mp4"), b"0123456789")
            .await
            .unwrap();
        fs::write(root.path().join("private.mp4"), b"outside")
            .await
            .unwrap();
        let folders = [Folder {
            name: "My videos".into(),
            dir,
        }];
        let job = |path: &str, method: &str| AgentJob {
            id: "fixture".into(),
            path: path.into(),
            method: method.into(),
            range: Some("bytes=2-4".into()),
        };
        let get = serve(&folders, &job("/fs/My%20videos/my%20clip.mp4", "GET")).await;
        assert_eq!(get.status, 206);
        assert_eq!(get.meta.range.as_deref(), Some("bytes 2-4/10"));
        assert_eq!(get.body.as_bytes().unwrap(), b"234");
        let head = serve(&folders, &job("/fs/My%20videos/my%20clip.mp4", "HEAD")).await;
        assert_eq!(head.status, 206);
        assert_eq!(head.meta.length, Some(3));
        assert_eq!(head.body.as_bytes().unwrap(), b"");
        for path in [
            "/fs/My%20videos/%2e%2e/private.mp4",
            "/fs/My%20videos/.hidden",
            "/fs/My%20videos/%2Fprivate.mp4",
            "/fs/My%20videos/%bad",
            "/fs/Unknown/",
        ] {
            assert_eq!(
                serve(&folders, &job(path, "GET")).await.status,
                404,
                "{path}"
            );
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                root.path().join("private.mp4"),
                folders[0].dir.join("link.mp4"),
            )
            .unwrap();
            assert_eq!(
                serve(&folders, &job("/fs/My%20videos/link.mp4", "GET"))
                    .await
                    .status,
                404
            );
        }
    }

    #[test]
    fn single_byte_ranges_match_the_reference() {
        assert_eq!(range(Some("bytes=-2"), 10), Ok(Some((8, 9))));
        assert_eq!(range(Some("bytes=4-"), 10), Ok(Some((4, 9))));
        assert_eq!(range(Some("bytes=4-50"), 10), Ok(Some((4, 9))));
        assert_eq!(range(Some("bytes=10-"), 10), Err(()));
        assert_eq!(range(Some("bytes=0-2,7-8"), 10), Ok(None));
    }
}

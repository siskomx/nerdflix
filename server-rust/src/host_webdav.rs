use std::{collections::BTreeSet, time::Duration};

use anyhow::{Context, Result, ensure};
use percent_encoding::percent_decode_str;
use reqwest::{Client, Method, Response, StatusCode, Url};
use roxmltree::{Document, Node};

use crate::StorageItem;

const DAV: &str = "DAV:";
const LIMIT: usize = 2 * 1024 * 1024;
const PROPERTIES: &str = "<propfind xmlns=\"DAV:\"><prop><resourcetype/><displayname/><getcontentlength/></prop></propfind>";

#[derive(Clone)]
pub(crate) struct WebDav {
    root: Url,
    username: String,
    password: String,
    client: Client,
}

impl WebDav {
    pub(crate) fn new(uri: &str, username: String, password: String) -> Result<Self> {
        let mut root = Url::parse(uri)?;
        ensure!(
            matches!(root.scheme(), "http" | "https")
                && root.username().is_empty()
                && root.password().is_none()
                && root.query().is_none()
                && root.fragment().is_none(),
            "Use a WebDAV collection address without embedded credentials"
        );
        ensure!(
            matches!(root.host(), Some(url::Host::Ipv4(ip)) if ip.is_private() || (cfg!(test) && ip.is_loopback())),
            "Choose the NAS's private IPv4 address"
        );
        if !root.path().ends_with('/') {
            root.path_segments_mut()
                .map_err(|_| anyhow::anyhow!("Invalid WebDAV collection"))?
                .push("");
        }
        ensure!(clean(&root), "Invalid WebDAV path");
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(4))
            .read_timeout(Duration::from_secs(8))
            .build()?;
        Ok(Self {
            root,
            username,
            password,
            client,
        })
    }

    pub(crate) fn key(&self) -> String {
        format!("webdav:{}", self.root)
    }

    fn within(&self, parent: &Url, path: &str) -> Option<Url> {
        let url = parent.join(path).ok()?;
        (url.origin() == self.root.origin()
            && url.path().starts_with(self.root.path())
            && clean(&url))
        .then_some(url)
    }

    fn request(&self, method: Method, url: Url) -> reqwest::RequestBuilder {
        let request = self.client.request(method, url);
        if self.username.is_empty() {
            request
        } else {
            request.basic_auth(&self.username, Some(&self.password))
        }
    }

    pub(crate) async fn list(&self) -> Result<Vec<StorageItem>> {
        let mut to_visit = vec![self.root.clone()];
        let mut seen = BTreeSet::new();
        let mut files = Vec::new();
        while let Some(folder) = to_visit.pop() {
            if !seen.insert(folder.path().to_owned()) {
                continue;
            }
            ensure!(
                seen.len() <= 128 && files.len() <= 10_000,
                "WebDAV source is too large"
            );
            let mut response = self
                .request(Method::from_bytes(b"PROPFIND")?, folder.clone())
                .header("Depth", "1")
                .header("Content-Type", "application/xml")
                .body(PROPERTIES)
                .timeout(Duration::from_secs(20))
                .send()
                .await?;
            ensure!(
                response.status() == StatusCode::MULTI_STATUS,
                "WebDAV inventory is unavailable"
            );
            let mut xml = Vec::new();
            while let Some(chunk) = response.chunk().await? {
                ensure!(
                    xml.len() + chunk.len() <= LIMIT,
                    "WebDAV inventory is too large"
                );
                xml.extend_from_slice(&chunk);
            }
            let text = std::str::from_utf8(&xml)?;
            let document = Document::parse(text)?;
            ensure!(
                document.root_element().has_tag_name((DAV, "multistatus")),
                "Invalid WebDAV response"
            );
            for item in document
                .root_element()
                .children()
                .filter(|node| node.has_tag_name((DAV, "response")))
            {
                let href = field(item, "href")
                    .and_then(|node| node.text())
                    .context("WebDAV item lacks a path")?;
                let url = self
                    .within(&folder, href)
                    .context("WebDAV item is outside the configured folder")?;
                if url.path().trim_end_matches('/') == folder.path().trim_end_matches('/') {
                    continue;
                }
                let prop = item
                    .children()
                    .filter(|node| node.has_tag_name((DAV, "propstat")))
                    .find_map(|node| {
                        let status = field(node, "status")?.text()?;
                        (status.split_ascii_whitespace().nth(1) == Some("200"))
                            .then(|| field(node, "prop"))
                            .flatten()
                    })
                    .context("Could not read WebDAV item metadata")?;
                if field(prop, "resourcetype")
                    .and_then(|node| field(node, "collection"))
                    .is_some()
                {
                    let mut directory = url;
                    if !directory.path().ends_with('/') {
                        directory
                            .path_segments_mut()
                            .map_err(|_| anyhow::anyhow!("Invalid WebDAV directory"))?
                            .push("");
                    }
                    to_visit.push(directory);
                } else {
                    let length = field(prop, "getcontentlength")
                        .and_then(|node| node.text())
                        .and_then(|value| value.trim().parse::<u64>().ok())
                        .context("WebDAV item lacks a length")?;
                    let name = field(prop, "displayname")
                        .and_then(|node| node.text())
                        .map(str::to_owned)
                        .or_else(|| {
                            url.path_segments()?.next_back().map(|name| {
                                percent_decode_str(name).decode_utf8_lossy().into_owned()
                            })
                        })
                        .unwrap_or_default();
                    if !name.is_empty() && length > 0 {
                        ensure!(files.len() < 10_000, "WebDAV source is too large");
                        files.push(StorageItem {
                            key: url.path().to_owned(),
                            name,
                            length,
                            duration: None,
                        });
                    }
                }
            }
        }
        Ok(files)
    }

    pub(crate) async fn read(
        &self,
        key: &str,
        start: u64,
        end: u64,
        size: u64,
    ) -> Result<Response> {
        let url = self
            .within(&self.root, key)
            .context("WebDAV item is outside the configured folder")?;
        let response = self
            .request(Method::GET, url)
            .header("Range", format!("bytes={start}-{end}"))
            .send()
            .await?;
        let expected = format!("bytes {start}-{end}/{size}");
        let whole = start == 0 && end.checked_add(1) == Some(size);
        ensure!(
            (response.status() == StatusCode::PARTIAL_CONTENT
                && response
                    .headers()
                    .get("content-range")
                    .and_then(|value| value.to_str().ok())
                    == Some(expected.as_str()))
                || (whole && response.status() == StatusCode::OK),
            "WebDAV source does not support this range"
        );
        ensure!(
            response.content_length() == Some(end - start + 1),
            "WebDAV source length changed"
        );
        Ok(response)
    }
}

fn clean(url: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path_segments().is_some_and(|parts| {
            parts.into_iter().all(|part| {
                percent_decode_str(part).decode_utf8().is_ok_and(|value| {
                    value != "." && value != ".." && !value.contains(['/', '\\', '\0'])
                })
            })
        })
}

fn field<'a, 'input>(node: Node<'a, 'input>, name: &str) -> Option<Node<'a, 'input>> {
    node.children()
        .find(|child| child.has_tag_name((DAV, name)))
}

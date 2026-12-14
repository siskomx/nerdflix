use std::{
    collections::HashSet,
    sync::{LazyLock, RwLock},
};

use url::Url;

use crate::preferences::browser_address;

pub const HOST_LIST_URL: &str =
    "https://pgl.yoyo.org/adservers/serverlist.php?hostformat=nohtml&showintro=0&mimetype=plaintext";
pub const MAX_HOST_LIST_BYTES: usize = 1024 * 1024;
const MAX_HOSTS: usize = 16_384;

const TRACKED_HOSTS: &[&str] = &[
    "adnxs.com",
    "doubleclick.net",
    "googlesyndication.com",
    "googletagmanager.com",
    "outbrain.com",
    "popads.net",
    "scorecardresearch.com",
    "taboola.com",
];

pub static BROWSER_FILTER: BrowserFilter = BrowserFilter {
    hosts: LazyLock::new(RwLock::default),
};

pub struct BrowserFilter {
    hosts: LazyLock<RwLock<HashSet<String>>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Rejection {
    InvalidAddress,
    BlockedHost,
    CrossOriginRedirect,
}

impl Rejection {
    pub fn reason(&self) -> &'static str {
        match self {
            Self::InvalidAddress => "invalid_address",
            Self::BlockedHost => "blocked_host",
            Self::CrossOriginRedirect => "cross_origin_redirect",
        }
    }
}

impl BrowserFilter {
    /// Replace the cache only after validating a nonempty, bounded host list.
    pub fn replace_hosts(&self, text: &str) -> usize {
        if text.len() > MAX_HOST_LIST_BYTES {
            return 0;
        }
        let mut hosts = HashSet::new();
        for line in text.lines() {
            let host = line.trim().trim_end_matches('.');
            if valid_host(host) {
                hosts.insert(host.to_ascii_lowercase());
                if hosts.len() > MAX_HOSTS {
                    return 0;
                }
            }
        }
        let count = hosts.len();
        if count != 0 {
            *self
                .hosts
                .write()
                .unwrap_or_else(|error| error.into_inner()) = hosts;
        }
        count
    }

    pub fn navigation(
        &self,
        url: &str,
        page: Option<&str>,
        shield: bool,
        redirect: bool,
    ) -> Result<Url, Rejection> {
        let url = browser_address(url).ok_or(Rejection::InvalidAddress)?;
        if shield {
            if self.blocked_host(&url) {
                return Err(Rejection::BlockedHost);
            }
            if redirect
                && page
                    .and_then(browser_address)
                    .is_some_and(|page| page.origin() != url.origin())
            {
                return Err(Rejection::CrossOriginRedirect);
            }
        }
        Ok(url)
    }

    /// Browser network hooks pass document requests as main frames to apply host rules only.
    pub fn resource(&self, raw: &str, main_frame: bool) -> bool {
        // Resource URLs can exceed the address bar limit, e.g. signed stream URLs.
        if raw.len() > 64 * 1024 {
            return false;
        }
        let Ok(url) = Url::parse(raw) else {
            return false;
        };
        if !matches!(url.scheme(), "http" | "https") {
            return false;
        }
        self.blocked_host(&url)
            || (!main_frame
                && (url.domain().is_some_and(|host| {
                    let host = host.trim_end_matches('.');
                    host == "google-analytics.com" || host.ends_with(".google-analytics.com")
                }) || blocked_path(&url)))
    }

    fn blocked_host(&self, url: &Url) -> bool {
        let Some(host) = url.domain() else {
            return false;
        };
        let mut host = host.trim_end_matches('.');
        let hosts = self.hosts.read().unwrap_or_else(|error| error.into_inner());
        while let Some((_, parent)) = host.split_once('.') {
            if TRACKED_HOSTS.contains(&host) || hosts.contains(host) {
                return true;
            }
            host = parent;
        }
        false
    }
}

fn valid_host(host: &str) -> bool {
    host.len() <= 253
        && host.contains('.')
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

fn blocked_path(url: &Url) -> bool {
    let path = url.path().to_ascii_lowercase();
    path.split('/').any(|part| {
        let segment = part.split(['.', '-', '_']).next().unwrap_or_default();
        if matches!(
            segment,
            "pagead"
                | "adserver"
                | "popunder"
                | "popad"
                | "popads"
                | "adsbygoogle"
                | "doubleclick"
                | "ima3"
                | "prebid"
                | "omsdk"
        ) {
            return true;
        }
        if matches!(
            part,
            "ads" | "gpt.js" | "analytics.js" | "gtag.js" | "fbevents.js"
        ) {
            return true;
        }
        part.rsplit_once('.').is_some_and(|(stem, extension)| {
            matches!(extension, "js" | "php" | "html")
                && stem
                    .rsplit(['.', '-', '_'])
                    .next()
                    .is_some_and(|name| matches!(name, "ad" | "ads" | "adv" | "banner" | "banners"))
        })
    }) || url.query_pairs().any(|(name, _)| {
        name.eq_ignore_ascii_case("adunit") || name.eq_ignore_ascii_case("ad_type")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_ad_hosts_and_subresources_with_path_rules() {
        let filter = BrowserFilter {
            hosts: LazyLock::new(RwLock::default),
        };
        assert_eq!(
            filter.replace_hosts(
                "# hosts\r\nads.example.org.\nSPIES.EXAMPLE.NET\nhttps://invalid.org\n"
            ),
            2
        );
        assert_eq!(filter.replace_hosts("# empty"), 0);
        assert!(filter.resource("https://a.ads.example.org./a", true));
        assert!(filter.resource("https://www.spies.example.net/a", false));
        assert!(filter.resource("https://securepubads.g.doubleclick.net/a", false));
        assert!(!filter.resource("https://notdoubleclick.net/a", false));
        assert!(!filter.resource("https://example.org/a", false));
        assert!(filter.resource("https://x.test/PageAd/show", false));
        assert!(filter.resource("https://x.test/js/banner.js?v=2", false));
        assert!(filter.resource("https://x.test/video?adunit=3", false));
        assert!(filter.resource("https://www.googletagmanager.com/gtm.js", false));
        assert!(!filter.resource("https://x.test/pagead/show", true));
        assert!(!filter.resource("https://x.test/downloads/thread.js", false));
        assert!(!filter.resource("https://x.test/shadows.html", false));
        assert!(!filter.resource("https://x.test/?next=https://googletagmanager.com/", false));
        assert!(!filter.resource("file:///pagead/show", false));
    }

    #[test]
    fn navigation_enforces_isolation_even_with_shield_off() {
        assert_eq!(
            BROWSER_FILTER.navigation("file:///private", None, false, false),
            Err(Rejection::InvalidAddress)
        );
        assert_eq!(
            BROWSER_FILTER.navigation("https://user@x.test/", None, false, false),
            Err(Rejection::InvalidAddress)
        );
        assert_eq!(
            BROWSER_FILTER.navigation("https://doubleclick.net./", None, true, false),
            Err(Rejection::BlockedHost)
        );
        assert_eq!(
            BROWSER_FILTER.navigation("https://x.test/", Some("https://y.test/"), true, true),
            Err(Rejection::CrossOriginRedirect)
        );
        assert!(BROWSER_FILTER
            .navigation(
                "https://doubleclick.net/",
                Some("https://y.test/"),
                false,
                true
            )
            .is_ok());
        assert!(BROWSER_FILTER
            .navigation(
                "https://x.test/static/banner.js",
                Some("https://x.test/"),
                true,
                true
            )
            .is_ok());
    }
}

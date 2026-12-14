use std::{collections::HashMap, path::Path, process::Stdio, time::Duration};
use tokio::{
    process::{Child, Command},
    task::JoinHandle,
};

use crate::http::Shared;

#[derive(PartialEq, Eq)]
struct Site {
    id: String,
    secret: String,
    endpoint: String,
}

fn site(data: &Path) -> Option<Site> {
    let raw = std::fs::read_to_string(data.join("pangolin.env")).unwrap_or_default();
    let local: HashMap<_, _> = raw
        .lines()
        .filter_map(|line| line.split_once('='))
        .map(|(name, value)| {
            let value = value.trim();
            let value = value
                .strip_prefix('\'')
                .and_then(|s| s.strip_suffix('\''))
                .unwrap_or(value);
            (name.trim(), value.replace("'\\''", "'"))
        })
        .collect();
    let read = |key: &str| {
        std::env::var(key)
            .ok()
            .filter(|v| !v.is_empty())
            .or_else(|| local.get(key).cloned())
    };
    let id = read("SITE_ID")?;
    let secret = read("SITE_SECRET")?;
    if id.is_empty()
        || secret.is_empty()
        || id.contains(char::is_control)
        || secret.contains(char::is_control)
    {
        return None;
    }
    let endpoint = read("PANGOLIN_ENDPOINT").unwrap_or_else(|| "https://app.pangolin.net".into());
    let url = crate::network::http_url(&endpoint).ok()?;
    if url.scheme() != "https" || url.query().is_some() || url.fragment().is_some() {
        return None;
    }
    Some(Site {
        id,
        secret,
        endpoint,
    })
}

pub fn start(state: &Shared) -> Option<JoinHandle<()>> {
    if !state.capabilities.platform_helpers
        || std::env::var("NERDFLIX_PANGOLIN_CONNECTOR").as_deref() != Ok("managed")
    {
        return None;
    }
    let program = std::env::var_os("NERDFLIX_NEWT")?;
    let data = state.data_dir.clone();
    Some(tokio::spawn(async move {
        let mut last = None;
        let mut child: Option<Child> = None;
        let mut timer = tokio::time::interval(Duration::from_secs(5));
        loop {
            timer.tick().await;
            let next = site(&data);
            if next == last
                && child
                    .as_mut()
                    .is_some_and(|child| child.try_wait().is_ok_and(|status| status.is_none()))
            {
                continue;
            }
            if let Some(mut old) = child.take() {
                let _ = old.kill().await;
            }
            child = next.as_ref().and_then(|site| {
                let mut command = Command::new(&program);
                command
                    .env_clear()
                    .env("NEWT_ID", &site.id)
                    .env("NEWT_SECRET", &site.secret)
                    .env("PANGOLIN_ENDPOINT", &site.endpoint)
                    .current_dir(&data)
                    .kill_on_drop(true)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                for key in ["PATH", "SystemRoot", "WINDIR", "NEWT_SYSTEM_SUBSTRATE"] {
                    if let Some(value) = std::env::var_os(key) {
                        command.env(key, value);
                    }
                }
                command.spawn().ok()
            });
            last = next;
        }
    }))
}

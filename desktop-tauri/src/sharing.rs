use std::{net::IpAddr, path::PathBuf};

use nerdflix_agent::{
    sharing::{Config, run},
    tuner,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Manager, State as AppState, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{Mutex, oneshot, watch};
use tokio::task::JoinHandle;

use crate::{Connection, sharing_resume};

#[derive(Default)]
pub struct State(Mutex<Runtime>);

#[derive(Default)]
struct Runtime {
    folders: Vec<(String, PathBuf)>,
    worker: Option<Worker>,
    saved: bool,
    notice: String,
    ask: Option<(String, String, String)>, // server, code, poll secret of a pending approval request
    offered: Option<String>, // key an admin session on the connected server just issued to this PC
}

struct Worker {
    stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
    status: watch::Receiver<String>,
    server: String,
    tuner: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Settings {
    addresses: Vec<String>,
    tuner: Option<String>,
    folders: Vec<(String, PathBuf)>,
    key: String,
}

#[derive(Serialize)]
pub struct ShareView {
    running: bool,
    resume: bool,
    can_resume: bool,
    status: String,
    server: Option<String>,
    tuner: Option<String>,
    folders: Vec<String>,
}

impl Runtime {
    fn running(&self) -> bool {
        self.worker
            .as_ref()
            .is_some_and(|worker| !worker.task.is_finished())
    }

    fn view(&self) -> ShareView {
        ShareView {
            running: self.running(),
            resume: self.saved,
            can_resume: cfg!(windows),
            status: self.worker.as_ref().map_or_else(
                || self.notice.clone(),
                |worker| worker.status.borrow().clone(),
            ),
            server: self.worker.as_ref().map(|worker| worker.server.clone()),
            tuner: self.worker.as_ref().and_then(|worker| worker.tuner.clone()),
            folders: self.folders.iter().map(|(name, _)| name.clone()).collect(),
        }
    }
}

fn credential_origin(origin: &str) -> bool {
    use reqwest::Url;
    let Ok(url) = Url::parse(origin) else {
        return false;
    };
    if crate::address(origin).is_err() {
        return false;
    }
    if url.scheme() == "https" {
        return true;
    }
    url.host_str().is_some_and(
        |host| match host.trim_matches(['[', ']']).parse::<IpAddr>() {
            // A tailnet (first octet 100, second 64 to 127) is encrypted end to end by Tailscale.
            Ok(IpAddr::V4(ip)) => {
                ip.is_loopback()
                    || ip.is_private()
                    || ip.is_link_local()
                    || (ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1]))
            }
            Ok(IpAddr::V6(ip)) => {
                ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local()
            }
            Err(_) => !host.contains('.') || host.ends_with(".local"),
        },
    )
}

impl Settings {
    fn config(&mut self) -> Result<Config, String> {
        let (server, _) = self
            .addresses
            .split_first()
            .ok_or("Connect to a server first.")?;
        if !credential_origin(server) {
            return Err("Use an HTTPS sharing server or a local network address.".into());
        }
        self.addresses.retain(|origin| credential_origin(origin));
        if self.key.trim().is_empty() {
            return Err("Enter a sharing key from the server.".into());
        }
        self.tuner = self.tuner.as_deref().map(crate::address).transpose()?;
        if self.tuner.is_none() && self.folders.is_empty() {
            return Err("Add a tuner address or at least one folder to share.".into());
        }
        let folders: Vec<_> = self
            .folders
            .iter()
            .map(|(name, dir)| json!({ "name": name, "dir": dir }))
            .collect();
        serde_json::from_value(json!({
            "server": self.addresses[0], "alt": &self.addresses[1..], "hdhr": self.tuner, "folders": folders,
        }))
        .map_err(|_| "Sharing configuration is invalid.".into())
    }
}

fn settings_path(connection: &Connection) -> PathBuf {
    connection.config.with_file_name("sharing.dpapi")
}

fn spawn_worker(client: reqwest::Client, config: Config, settings: Settings) -> Worker {
    let (stop, stopped) = oneshot::channel();
    let (notify, status) = watch::channel("Connecting to Nerdflix…".to_owned());
    let task = tokio::spawn(async move {
        #[cfg(windows)]
        let _keep_awake =
            crate::wake::SystemRequest::acquire("Nerdflix tuner and folder sharing").ok();
        let result = tokio::select! {
            result = run(client, config, settings.key, |message| { notify.send_replace(message.to_owned()); }) => result,
            _ = stopped => Ok(()),
        };
        notify.send_replace(
            if result.is_ok() {
                "Sharing stopped."
            } else {
                "Sharing could not start."
            }
            .into(),
        );
    });
    Worker {
        stop,
        task,
        status,
        server: settings.addresses[0].clone(),
        tuner: settings.tuner,
    }
}

pub async fn resume_saved(app: AppHandle) {
    let connection = app.state::<Connection>();
    let state = app.state::<State>();
    let mut runtime = state.0.lock().await;
    if runtime.running() {
        return;
    }
    match sharing_resume::load::<Settings>(&settings_path(&connection)).await {
        Ok(Some(mut settings)) => {
            runtime.saved = true;
            match settings.config() {
                Ok(config) => {
                    runtime.folders.clone_from(&settings.folders);
                    runtime.worker =
                        Some(spawn_worker(connection.client.clone(), config, settings));
                }
                Err(message) => runtime.notice = message,
            }
        }
        Ok(None) => {}
        Err(message) => {
            runtime.saved = true;
            runtime.notice = message;
        }
    }
}

fn local(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "sharing" {
        return Err("Open the local sharing window.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn share_find_tuners(
    window: WebviewWindow,
    connection: AppState<'_, Connection>,
) -> Result<Vec<tuner::Tuner>, String> {
    local(&window)?;
    tuner::discover(&connection.client).await.map_err(|_| {
        "HDHomeRun discovery is unavailable. You can enter an address manually.".into()
    })
}

#[tauri::command]
pub async fn share_pick(
    app: AppHandle,
    window: WebviewWindow,
    state: AppState<'_, State>,
) -> Result<Vec<String>, String> {
    local(&window)?;
    let (selection, picked) = oneshot::channel();
    app.dialog()
        .file()
        .set_parent(&window)
        .set_title("Choose a folder to share read-only")
        .pick_folder(move |path| {
            let _ = selection.send(path);
        });
    let choice = picked
        .await
        .map_err(|_| "Folder dialog closed unexpectedly.")?;
    let mut runtime = state.0.lock().await;
    if runtime.running() {
        return Err("Stop sharing before changing folders.".into());
    }
    let folders = &mut runtime.folders;
    if let Some(path) = choice {
        let path = path.into_path().map_err(|_| "Choose a local folder.")?;
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .filter(|value| !value.starts_with('.') && *value != "index.json")
            .ok_or("Choose a named folder.")?
            .to_owned();
        if let Some((_, previous)) = folders.iter().find(|(label, _)| label == &name) {
            if previous != &path {
                return Err("A different folder already uses that name.".into());
            }
        } else {
            folders.push((name, path));
        }
    }
    Ok(folders.iter().map(|(label, _)| label.clone()).collect())
}

#[tauri::command]
pub async fn share_remove(
    window: WebviewWindow,
    state: AppState<'_, State>,
    name: String,
) -> Result<Vec<String>, String> {
    local(&window)?;
    let mut runtime = state.0.lock().await;
    if runtime.running() {
        return Err("Stop sharing before changing folders.".into());
    }
    let folders = &mut runtime.folders;
    folders.retain(|(label, _)| label != &name);
    Ok(folders.iter().map(|(label, _)| label.clone()).collect())
}

#[tauri::command]
pub async fn share_status(
    window: WebviewWindow,
    state: AppState<'_, State>,
) -> Result<ShareView, String> {
    local(&window)?;
    Ok(state.0.lock().await.view())
}

#[tauri::command]
pub async fn share_start(
    window: WebviewWindow,
    connection: AppState<'_, Connection>,
    state: AppState<'_, State>,
    key: String,
    tuner: Option<String>,
    resume: bool,
) -> Result<ShareView, String> {
    local(&window)?;
    let mut runtime = state.0.lock().await;
    if runtime.running() {
        return Err("Sharing is already running.".into());
    }
    let mut settings = Settings {
        addresses: connection.saved().await,
        tuner,
        folders: runtime.folders.clone(),
        key,
    };
    let config = settings.config()?;
    let path = settings_path(&connection);
    if resume {
        sharing_resume::save(&path, &settings).await?;
    } else {
        sharing_resume::clear(&path).await?;
    }
    runtime.saved = resume;
    runtime.worker = Some(spawn_worker(connection.client.clone(), config, settings));
    Ok(runtime.view())
}

/// An admin signed in to the connected server issued a sharing key for this PC: hand it to the sharing window.
pub async fn receive_key(app: &AppHandle, origin: &str, key: String) {
    let connection = app.state::<Connection>();
    let connected = connection.saved().await.into_iter().next();
    if connected.as_deref().map(|s| s.trim_end_matches('/')) != Some(origin.trim_end_matches('/'))
        || !credential_origin(origin)
        || key.trim().is_empty()
    {
        return;
    }
    app.state::<State>().0.lock().await.offered = Some(key);
    crate::show_local(app, "sharing", "Share a tuner or folder");
    if let Some(window) = app.get_webview_window("sharing") {
        let _ = window.eval("window.dispatchEvent(new Event('nerdflix-share-key'))");
    }
}

/// The key from [`receive_key`], once.
#[tauri::command]
pub async fn share_take_key(
    window: WebviewWindow,
    state: AppState<'_, State>,
) -> Result<Option<String>, String> {
    local(&window)?;
    Ok(state.0.lock().await.offered.take())
}

/// Ask the connected server to let this PC share: the server admin types the code shown here to approve.
#[tauri::command]
pub async fn share_ask(
    window: WebviewWindow,
    connection: AppState<'_, Connection>,
    state: AppState<'_, State>,
) -> Result<String, String> {
    local(&window)?;
    let server = connection
        .saved()
        .await
        .into_iter()
        .next()
        .ok_or("Connect to a server first.")?;
    if !credential_origin(&server) {
        return Err("Use an HTTPS sharing server or a local network address.".into());
    }
    let name = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "This PC".into());
    let reply: serde_json::Value = connection
        .client
        .post(format!("{server}/api/agents/pair/start"))
        .json(&json!({ "name": name }))
        .send()
        .await
        .map_err(|_| "Could not reach the server.")?
        .error_for_status()
        .map_err(|_| "The server refused the request. Try again in a minute.")?
        .json()
        .await
        .map_err(|_| "The server sent an unexpected answer.")?;
    let (Some(code), Some(secret)) = (reply["code"].as_str(), reply["pollSecret"].as_str()) else {
        return Err("The server sent an unexpected answer.".into());
    };
    state.0.lock().await.ask = Some((server, code.to_owned(), secret.to_owned()));
    Ok(code.to_owned())
}

/// Wait (up to five minutes) for the admin to approve the code from [`share_ask`]; returns the sharing key.
#[tauri::command]
pub async fn share_wait(
    window: WebviewWindow,
    connection: AppState<'_, Connection>,
    state: AppState<'_, State>,
) -> Result<String, String> {
    local(&window)?;
    let (server, code, secret) = state
        .0
        .lock()
        .await
        .ask
        .clone()
        .ok_or("Ask the server first.")?;
    for _ in 0..150 {
        let reply: serde_json::Value = connection
            .client
            .post(format!("{server}/api/pair/poll"))
            .json(&json!({ "code": code, "pollSecret": secret }))
            .send()
            .await
            .map_err(|_| "Lost the connection to the server.")?
            .json()
            .await
            .map_err(|_| "The server sent an unexpected answer.")?;
        match reply["status"].as_str() {
            Some("approved") => {
                state.0.lock().await.ask = None;
                return reply["token"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| "The server sent an unexpected answer.".into());
            }
            Some("pending") => tokio::time::sleep(std::time::Duration::from_secs(2)).await,
            _ => break,
        }
    }
    state.0.lock().await.ask = None;
    Err("The request expired. Ask again.".into())
}

#[tauri::command]
pub async fn share_stop(
    window: WebviewWindow,
    connection: AppState<'_, Connection>,
    state: AppState<'_, State>,
) -> Result<ShareView, String> {
    local(&window)?;
    let mut runtime = state.0.lock().await;
    let cleared = sharing_resume::clear(&settings_path(&connection)).await;
    if let Some(worker) = runtime.worker.take() {
        let _ = worker.stop.send(());
        let _ = worker.task.await;
    }
    if let Err(error) = cleared {
        runtime.notice = format!("Sharing stopped. {error}");
        return Err(runtime.notice.clone());
    }
    runtime.notice = "Sharing stopped.".into();
    runtime.saved = false;
    Ok(runtime.view())
}

#[cfg(test)]
mod tests {
    use super::credential_origin;

    /// A synthetic address in the carrier-grade NAT block when `second` is 64 to 127.
    fn tailnet(second: u8) -> String {
        format!("http://{}.{second}.0.1:8080", 100)
    }

    #[test]
    fn sharing_sends_keys_only_to_https_or_local_network_origins() {
        for origin in [
            "https://server.example",
            "http://127.0.0.1:8080",
            "http://192.168.1.2",
            "http://[::1]",
            "http://nerdflix.local",
            tailnet(100).as_str(),
        ] {
            assert!(credential_origin(origin), "{origin}");
        }
        for origin in [
            "http://server.example",
            "http://8.8.8.8",
            tailnet(128).as_str(),
            "http://localhost@server.example",
            "file:///tmp",
        ] {
            assert!(!credential_origin(origin), "{origin}");
        }
    }
}

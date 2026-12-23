use std::{
    net::Ipv4Addr,
    path::{Path, PathBuf},
    time::Duration,
};

use reqwest::{Method, RequestBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;

use crate::{LocalTuner, LocalWebDav};
pub use nerdflix_library_core::library_selection::LibraryMode as HostMode;

#[derive(Default)]
pub struct LocalHost(tokio::sync::Mutex<State>);

#[derive(Default)]
struct State {
    mode: HostMode,
    host: Option<nerdflix_server::ServerHandle>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SettingsAction {
    Status,
    Mode {
        mode: HostMode,
    },
    Setup {
        mode: HostMode,
    },
    EnableLan {
        address: Option<Ipv4Addr>,
        port: u16,
    },
    DisableLan,
    Autostart {
        enabled: bool,
    },
    Approve {
        code: String,
        /// None pairs to a separate Guest profile, created on first use.
        profile: Option<i64>,
    },
    Devices,
    Revoke {
        id: i64,
    },
}

#[derive(Serialize)]
pub struct Settings {
    mode: HostMode,
    running: bool,
    media_folder: Option<String>,
    media_names: Vec<String>,
    title_count: Option<u64>,
    lan: Option<nerdflix_server::LanStatus>,
    lan_addresses: Vec<Ipv4Addr>,
    devices: Option<Vec<Device>>,
    profiles: Option<Vec<Device>>,
    /// None while stopped. Otherwise whether FFmpeg is there to convert videos.
    conversion: Option<bool>,
    autostart: bool,
}

/// A paired device or a profile: both are an ID and a name here.
#[derive(Deserialize, Serialize)]
struct Device {
    id: i64,
    name: String,
}

impl LocalHost {
    pub fn load(app: &AppHandle) -> Self {
        let mode = data_directory(app)
            .ok()
            .and_then(|dir| {
                tauri::async_runtime::block_on(crate::sharing_resume::load(&dir.join("mode.bin")))
                    .unwrap_or_default()
            })
            .unwrap_or_default();
        Self(tokio::sync::Mutex::new(State { mode, host: None }))
    }

    pub async fn mode(&self) -> HostMode {
        self.0.lock().await.mode
    }

    pub async fn library_context(&self) -> (HostMode, Option<String>) {
        let state = self.0.lock().await;
        let origin = state.host.as_ref().and_then(|host| {
            let status = host.status();
            status.running.then(|| format!("http://{}", status.address))
        });
        (state.mode, origin)
    }
}

pub async fn settings(app: &AppHandle, action: SettingsAction) -> Result<Settings, String> {
    let host_state = app.state::<LocalHost>();
    let mut state = host_state.0.lock().await;
    let mut devices = None;
    match action {
        SettingsAction::Status => {}
        SettingsAction::Mode { mode } => set_mode(app, &mut state, mode).await?,
        SettingsAction::Autostart { enabled } => set_autostart(enabled).await?,
        SettingsAction::Setup { mode } => {
            set_mode(app, &mut state, mode).await?;
            if mode == HostMode::Server {
                drop(state);
                show(app).await?;
                crate::activate(app, "setup");
                state = host_state.0.lock().await;
            }
        }
        action => {
            let host = state
                .host
                .as_mut()
                .filter(|host| host.status().running)
                .ok_or("Start the library on this PC first.")?;
            match action {
                SettingsAction::EnableLan { address, port } => {
                    let address = address
                        .or_else(|| nerdflix_server::host_addresses().into_iter().next())
                        .ok_or("Choose a network address in Advanced network settings.")?;
                    let lan = host.enable_lan(address, port, "nerdflix-windows")
                        .await
                        .map_err(|_| "Could not listen on that private or Tailscale IPv4 interface and port.")?;
                    remember_sharing(app, Some((address, lan.address.port()))).await?;
                }
                SettingsAction::DisableLan => {
                    remember_sharing(app, None).await?;
                    disable_lan(host).await?
                }
                SettingsAction::Approve { code, profile } => {
                    if host.status().lan.is_none() {
                        return Err("Turn on home network sharing first.".into());
                    }
                    if !nerdflix_library_core::client_actions::valid_pair_code(&code) {
                        return Err("Enter the six-digit code shown on the device.".into());
                    }
                    let admin = LocalAdmin::new(app, host).await?;
                    let profile = match profile {
                        Some(id) => id,
                        None => admin.guest_profile().await?,
                    };
                    admin
                        .request(Method::POST, "pair/approve")
                        .json(&json!({"code": code, "profileId": profile}))
                        .send()
                        .await
                        .map_err(|_| "Could not reach the local host.")?
                        .error_for_status()
                        .map_err(|_| "The pairing code expired or is unavailable.")?;
                }
                SettingsAction::Devices => {
                    devices = Some(LocalAdmin::new(app, host).await?.devices().await?)
                }
                SettingsAction::Revoke { id } => {
                    let admin = LocalAdmin::new(app, host).await?;
                    if !admin.devices().await?.iter().any(|device| device.id == id) {
                        return Err("Choose a paired device.".into());
                    }
                    // The host ends this device's open streams itself. Others keep watching.
                    admin
                        .request(Method::DELETE, &format!("devices/{id}"))
                        .send()
                        .await
                        .map_err(|_| "Could not reach the local host.")?
                        .error_for_status()
                        .map_err(|_| "Could not revoke the paired device.")?;
                    devices = Some(admin.devices().await?);
                }
                SettingsAction::Mode { .. }
                | SettingsAction::Setup { .. }
                | SettingsAction::Autostart { .. }
                | SettingsAction::Status => unreachable!(),
            }
        }
    }
    let current = state.host.as_ref().map(|host| host.status());
    let running = current.as_ref().is_some_and(|status| status.running);
    let mut title_count = None;
    let mut profiles = None;
    if let Some(host) = state.host.as_ref().filter(|_| running)
        && let Ok(admin) = LocalAdmin::new(app, host).await
    {
        let (paired, titles, known) = tokio::join!(
            async {
                if devices.is_none() {
                    admin.devices().await.ok()
                } else {
                    None
                }
            },
            admin.title_count(),
            admin.profiles(),
        );
        devices = devices.or(paired);
        title_count = titles;
        profiles = known.ok();
    }
    let saved =
        crate::sharing_resume::load::<SavedSources>(&data_directory(app)?.join("sources.bin"))
            .await
            .ok()
            .flatten()
            .unwrap_or_default();
    Ok(Settings {
        mode: state.mode,
        running,
        media_folder: saved
            .folder
            .map(|folder| folder.to_string_lossy().into_owned()),
        media_names: saved
            .webdav
            .into_iter()
            .map(|library| library.address)
            .collect(),
        title_count,
        conversion: current
            .as_ref()
            .filter(|_| running)
            .map(|status| status.capabilities.transcode),
        autostart: autostart().await,
        lan: current.and_then(|status| status.lan),
        lan_addresses: if running {
            nerdflix_server::host_addresses()
        } else {
            Vec::new()
        },
        devices,
        profiles,
    })
}

async fn set_mode(app: &AppHandle, state: &mut State, mode: HostMode) -> Result<(), String> {
    let data = data_directory(app)?;
    tokio::fs::create_dir_all(&data)
        .await
        .map_err(|_| "Could not create the private host directory.")?;
    crate::sharing_resume::save(&data.join("mode.bin"), &mode).await?;
    state.mode = mode;
    if mode == HostMode::Client {
        forget_sharing(app).await;
        stop_host(app, state).await?;
    } else if mode == HostMode::Server {
        let connection = app.state::<crate::Connection>();
        let player = connection.active_remote.lock().unwrap().take();
        if let Some(player) = player.and_then(|label| app.get_webview_window(&label)) {
            let _ = player.hide();
        }
    }
    Ok(())
}

/// Exists while this PC shares its library, so that sharing returns after a restart.
#[derive(Default, Deserialize, Serialize)]
struct Sharing {
    lan: Option<(Ipv4Addr, u16)>,
}

async fn remember_sharing(app: &AppHandle, lan: Option<(Ipv4Addr, u16)>) -> Result<(), String> {
    let path = data_directory(app)?.join("running.bin");
    crate::sharing_resume::save(&path, &Sharing { lan }).await
}

pub async fn forget_sharing(app: &AppHandle) {
    if let Ok(data) = data_directory(app) {
        let _ = crate::sharing_resume::clear(&data.join("running.bin")).await;
    }
}

/// The saved address, or one on the same kind of network after the router gave out a new one.
fn sharing_address(saved: Ipv4Addr, current: &[Ipv4Addr], waited: bool) -> Option<Ipv4Addr> {
    let tailnet = nerdflix_server::is_tailnet;
    current
        .iter()
        .find(|address| **address == saved)
        .or_else(|| {
            current
                .iter()
                .find(|address| waited && tailnet(**address) == tailnet(saved))
        })
        .copied()
}

pub async fn resume(app: AppHandle) {
    let Some(state) = app.try_state::<LocalHost>() else {
        return;
    };
    let Ok(data) = data_directory(&app) else {
        return;
    };
    if state.mode().await == HostMode::Client {
        return;
    }
    let Ok(Some(saved)) = crate::sharing_resume::load::<Sharing>(&data.join("running.bin")).await
    else {
        return;
    };
    if let Err(error) = open_host(&app, None, None, true).await {
        eprintln!("Could not resume sharing: {error}");
        return;
    }
    // Right after sign-in the network can still be starting.
    for attempt in 0..24 {
        let Some((address, port)) = saved.lan else {
            break;
        };
        let mut state = state.0.lock().await;
        let Some(host) = state.host.as_mut().filter(|host| {
            let status = host.status();
            status.running && status.lan.is_none()
        }) else {
            break;
        };
        let current = nerdflix_server::host_addresses();
        if let Some(address) = sharing_address(address, &current, attempt >= 6)
            && host
                .enable_lan(address, port, "nerdflix-windows")
                .await
                .is_ok()
        {
            break;
        }
        drop(state);
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
    if let Some(window) = app.get_webview_window("setup") {
        let _ = window.eval("window.dispatchEvent(new Event('nerdflix-host-changed'))");
    }
}

const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

async fn registry_tool(args: &[&str]) -> bool {
    tokio::process::Command::new("reg.exe")
        .args(args)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .status()
        .await
        .is_ok_and(|status| status.success())
}

async fn autostart() -> bool {
    registry_tool(&["query", RUN_KEY, "/v", "Nerdflix"]).await
}

async fn set_autostart(enabled: bool) -> Result<(), String> {
    let done = if enabled {
        let app = std::env::current_exe().map_err(|_| "Could not find the Nerdflix program.")?;
        let start = format!("\"{}\" --background", app.display());
        registry_tool(&["add", RUN_KEY, "/v", "Nerdflix", "/d", &start, "/f"]).await
    } else {
        !autostart().await || registry_tool(&["delete", RUN_KEY, "/v", "Nerdflix", "/f"]).await
    };
    done.then_some(())
        .ok_or_else(|| "Windows did not accept the startup setting.".into())
}

#[cfg(test)]
#[test]
fn sharing_resumes_on_the_same_kind_of_network() {
    let [home, moved] = [5, 9].map(|last| Ipv4Addr::new(192, 0, 2, last));
    let tailnet = Ipv4Addr::new(100, 101, 1, 1);
    assert_eq!(sharing_address(home, &[tailnet, home], false), Some(home));
    assert_eq!(sharing_address(home, &[tailnet, moved], false), None);
    assert_eq!(sharing_address(home, &[tailnet, moved], true), Some(moved));
    assert_eq!(sharing_address(tailnet, &[moved], true), None);
}

async fn disable_lan(host: &mut nerdflix_server::ServerHandle) -> Result<(), String> {
    host.disable_lan()
        .await
        .map_err(|_| "Could not stop LAN sharing cleanly.".into())
}

const GUEST: &str = "Guest";

struct LocalAdmin {
    origin: String,
    client: reqwest::Client,
    credentials: Credentials,
}

impl LocalAdmin {
    async fn new(app: &AppHandle, host: &nerdflix_server::ServerHandle) -> Result<Self, String> {
        Ok(Self {
            origin: format!("http://{}", host.status().address),
            client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(5))
                .build()
                .map_err(|_| "Could not prepare the local host request.")?,
            credentials: credentials(&data_directory(app)?).await?,
        })
    }

    fn request(&self, method: Method, route: &str) -> RequestBuilder {
        self.client
            .request(method, format!("{}/api/{route}", self.origin))
            .bearer_auth(&self.credentials.admin)
    }

    async fn title_count(&self) -> Option<u64> {
        let home: Value = self
            .request(Method::GET, "home")
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?
            .json()
            .await
            .ok()?;
        home["stats"]["items"].as_u64()
    }

    async fn profiles(&self) -> Result<Vec<Device>, String> {
        let error = "Could not load profiles.";
        self.request(Method::GET, "profiles")
            .send()
            .await
            .map_err(|_| error)?
            .error_for_status()
            .map_err(|_| error)?
            .json()
            .await
            .map_err(|_| error.into())
    }

    /// People outside the household get their own history and watchlist, not the owner's.
    async fn guest_profile(&self) -> Result<i64, String> {
        if let Some(guest) = self.profiles().await?.iter().find(|p| p.name == GUEST) {
            return Ok(guest.id);
        }
        let error = "Could not create the Guest profile.";
        let created: Device = self
            .request(Method::POST, "profiles")
            .json(&json!({"name": GUEST}))
            .send()
            .await
            .map_err(|_| error)?
            .error_for_status()
            .map_err(|_| error)?
            .json()
            .await
            .map_err(|_| error)?;
        Ok(created.id)
    }

    async fn devices(&self) -> Result<Vec<Device>, String> {
        let error = "Could not load paired devices.";
        let local: Value = self
            .client
            .get(format!("{}/api/me", self.origin))
            .bearer_auth(&self.credentials.device)
            .send()
            .await
            .map_err(|_| error)?
            .error_for_status()
            .map_err(|_| error)?
            .json()
            .await
            .map_err(|_| error)?;
        let local = local["id"].as_i64().ok_or(error)?;
        let mut devices: Vec<Device> = self
            .request(Method::GET, "devices")
            .send()
            .await
            .map_err(|_| error)?
            .error_for_status()
            .map_err(|_| error)?
            .json()
            .await
            .map_err(|_| error)?;
        devices.retain(|device| device.id != local);
        Ok(devices)
    }
}

#[derive(Deserialize, Serialize)]
struct Credentials {
    admin: String,
    device: String,
}

#[derive(Default, Deserialize, Serialize)]
struct SavedSources {
    folder: Option<PathBuf>,
    webdav: Vec<LocalWebDav>,
    recordings: Option<PathBuf>,
}

impl SavedSources {
    fn remember_webdav(&mut self, library: LocalWebDav) {
        self.webdav.retain(|entry| entry.address != library.address);
        self.webdav.push(library);
    }

    async fn restore_webdav(
        &self,
        host: &nerdflix_server::ServerHandle,
        updating: Option<&str>,
    ) -> usize {
        let mut failed = 0;
        for stored in &self.webdav {
            if updating != Some(stored.address.as_str()) && stored.index(host).await.is_err() {
                failed += 1;
            }
        }
        failed
    }
}

impl LocalWebDav {
    fn normalize(&mut self) -> Result<(), String> {
        let message =
            "Enter a private IPv4 WebDAV collection address without embedded credentials.";
        let mut url = reqwest::Url::parse(self.address.trim()).map_err(|_| message)?;
        let private = url
            .host_str()
            .and_then(|host| host.parse::<std::net::Ipv4Addr>().ok())
            .is_some_and(|address| address.is_private());
        if !private
            || !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(message.into());
        }
        if !url.path().ends_with('/') {
            url.path_segments_mut().map_err(|_| message)?.push("");
        }
        self.address = url.to_string();
        Ok(())
    }

    async fn index(&self, host: &nerdflix_server::ServerHandle) -> Result<(), String> {
        host.add_webdav(&self.address, self.username.clone(), self.password.clone())
            .await
            .map(|_| ())
            .map_err(|_| {
                "Could not index WebDAV. Check the address, credentials and folder.".into()
            })
    }
}

struct LocalLibrary {
    host: nerdflix_server::ServerHandle,
    origin: String,
    device: String,
    scan_failed: bool,
}

async fn credentials(data: &Path) -> Result<Credentials, String> {
    let path = data.join("credentials.bin");
    if let Some(saved) = crate::sharing_resume::load(&path).await? {
        return Ok(saved);
    }
    let credential = || rand::random::<u128>().to_string() + &rand::random::<u128>().to_string();
    let values = Credentials {
        admin: credential(),
        device: credential(),
    };
    crate::sharing_resume::save(&path, &values).await?;
    Ok(values)
}

// Only an explicitly isolated hybrid Tauri build gets host controls. The
// installed client/preview identifier keeps its existing setup and tray.
pub fn enabled(app: &tauri::App) -> bool {
    app.config().identifier == "local.nerdflix.desktop.hybrid"
}

pub async fn show(app: &AppHandle) -> Result<(), String> {
    if !open_host(app, None, None, false).await? {
        choose(app).await?;
    }
    Ok(())
}

pub async fn open_section(app: &AppHandle, section: &str) -> Result<(), String> {
    let state = app.state::<LocalHost>();
    let state = state.0.lock().await;
    let status = state
        .host
        .as_ref()
        .map(|host| host.status())
        .filter(|status| status.running)
        .ok_or("Start the server on this PC first.")?;
    let player = app
        .get_webview_window("local-player")
        .ok_or("The local library is unavailable.")?;
    let url = tauri::Url::parse(&format!("http://{}/#{}", status.address, section))
        .map_err(|_| "The local library address is unavailable.")?;
    player
        .navigate(url)
        .map_err(|_| "Could not open the local library.")?;
    crate::activate(app, player.label());
    Ok(())
}

pub async fn scan(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<LocalHost>();
    let state = state.0.lock().await;
    let host = state
        .host
        .as_ref()
        .filter(|host| host.status().running)
        .ok_or("Start the server before scanning the library.")?;
    let saved: SavedSources =
        crate::sharing_resume::load(&data_directory(app)?.join("sources.bin"))
            .await?
            .unwrap_or_default();
    if saved.folder.is_none() && saved.webdav.is_empty() {
        return Err("Add a media source before scanning.".into());
    }
    let mut unavailable = saved.restore_webdav(host, None).await;
    if saved.folder.is_some() {
        let result = LocalAdmin::new(app, host)
            .await?
            .request(Method::POST, "scan")
            .timeout(Duration::from_secs(120))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status);
        match result {
            Ok(response) => match response.json::<Value>().await {
                Ok(scan) if scan["offline"].as_array().is_some_and(Vec::is_empty) => {}
                _ => unavailable += 1,
            },
            Err(_) => unavailable += 1,
        }
    }
    match unavailable {
        0 => Ok(()),
        1 => Err("One media source could not be refreshed.".into()),
        count => Err(format!("{count} media sources could not be refreshed.")),
    }
}

async fn choose(app: &AppHandle) -> Result<(), String> {
    let mut picker = app
        .dialog()
        .file()
        .set_title("Select a read-only media folder");
    if let Some(window) = app.get_webview_window("setup") {
        picker = picker.set_parent(&window);
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    picker.pick_folder(move |chosen| {
        let _ = send.send(chosen.and_then(|selection| selection.into_path().ok()));
    });
    if let Some(folder) = receive.await.unwrap_or_default() {
        open_host(app, Some(folder), None, false).await?;
    }
    Ok(())
}

pub fn choose_recordings(app: &AppHandle) {
    let handle = app.clone();
    let mut picker = app
        .dialog()
        .file()
        .set_title("Choose a separate writable folder for recordings");
    if let Some(window) = app.get_webview_window("setup") {
        picker = picker.set_parent(&window);
    }
    picker.pick_folder(move |selected| {
        let Some(folder) = selected.and_then(|file| file.into_path().ok()) else {
            return;
        };
        tauri::async_runtime::spawn(async move {
            if let Err(message) = save_recording_folder(&handle, folder).await {
                show_error(&handle, message);
            }
        });
    });
}

async fn save_recording_folder(app: &AppHandle, folder: PathBuf) -> Result<(), String> {
    let state = app.state::<LocalHost>();
    let state = state.0.lock().await;
    if state.mode == HostMode::Client {
        return Err("Choose Share media from this PC in Servers first.".into());
    }
    if state
        .host
        .as_ref()
        .is_some_and(|host| host.status().running)
    {
        return Err("Stop the local host before changing the recording folder.".into());
    }
    let data = data_directory(app)?;
    tokio::fs::create_dir_all(&data)
        .await
        .map_err(|_| "Could not create the private host directory")?;
    let path = data.join("sources.bin");
    let mut saved: SavedSources = crate::sharing_resume::load(&path)
        .await?
        .unwrap_or_default();
    let chosen = folder
        .canonicalize()
        .map_err(|_| "The recording folder is unavailable.")?;
    if let Some(root) = saved
        .folder
        .as_ref()
        .and_then(|media| media.canonicalize().ok())
        && (root.starts_with(&chosen) || chosen.starts_with(root))
    {
        return Err("Choose a recording folder separate from the read-only media folder.".into());
    }
    saved.recordings = Some(chosen);
    crate::sharing_resume::save(&path, &saved).await?;
    app.dialog().message("Recording folder saved. Start the host with This device and keep Nerdflix running during recordings.")
        .title("Local recordings").show(|_| {});
    Ok(())
}

pub async fn add_tuner(app: &AppHandle, tuner: LocalTuner) -> Result<(), String> {
    let state = app.state::<LocalHost>();
    let state = state.0.lock().await;
    let status = state
        .host
        .as_ref()
        .map(|host| host.status())
        .filter(|status| status.running && status.capabilities.dvr)
        .ok_or("Choose a recording folder and start the local host first.")?;
    let credentials = credentials(&data_directory(app)?).await?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|_| "Could not configure the tuner.")?;
    let origin = format!("http://{}", status.address);
    let source: serde_json::Value = client.post(format!("{origin}/api/live/sources"))
        .bearer_auth(&credentials.admin)
        .json(&serde_json::json!({"type":"hdhomerun","name":"HDHomeRun","url":tuner.url,"epgUrl":tuner.guide}))
        .send().await.map_err(|_| "Could not add the tuner.")?
        .error_for_status().map_err(|_| "Check the tuner and guide addresses.")?
        .json().await.map_err(|_| "The host did not return the tuner ID.")?;
    let id = source["id"]
        .as_i64()
        .ok_or("The host did not return the tuner ID.")?;
    if !client
        .post(format!("{origin}/api/live/sources/{id}/refresh"))
        .bearer_auth(&credentials.admin)
        .send()
        .await
        .is_ok_and(|response| response.status().is_success())
    {
        let _ = client
            .delete(format!("{origin}/api/live/sources/{id}"))
            .bearer_auth(&credentials.admin)
            .send()
            .await;
        return Err("Could not import tuner channels. Check the tuner and guide addresses.".into());
    }
    Ok(())
}

fn show_error(app: &AppHandle, message: String) {
    app.dialog()
        .message(message)
        .title("Local host")
        .show(|_| {});
}

fn data_directory(app: &AppHandle) -> Result<PathBuf, String> {
    let profile = if let Some(profile) = std::env::var_os("NERDFLIX_DESKTOP_PROFILE") {
        PathBuf::from(profile)
    } else {
        app.path()
            .app_local_data_dir()
            .map_err(|_| "The private data directory is unavailable")?
    };
    Ok(profile.join("host"))
}

pub async fn add_webdav(app: &AppHandle, mut library: LocalWebDav) -> Result<(), String> {
    library.normalize()?;
    open_host(app, None, Some(library), false).await.map(|_| ())
}

async fn open_host(
    app: &AppHandle,
    folder: Option<PathBuf>,
    library: Option<LocalWebDav>,
    background: bool,
) -> Result<bool, String> {
    let state = app.state::<LocalHost>();
    let mut state = state.0.lock().await;
    if state.mode == HostMode::Client {
        return Err("Choose Share media from this PC in Servers first.".into());
    }
    let running = &mut state.host;
    let data = data_directory(app)?;
    let path = data.join("sources.bin");
    let mut saved: SavedSources = crate::sharing_resume::load(&path)
        .await?
        .unwrap_or_default();
    if let Some(host) = running.as_ref().filter(|host| host.status().running) {
        if let Some(library) = library {
            library.index(host).await?;
            saved.remember_webdav(library);
            crate::sharing_resume::save(&path, &saved).await?;
        }
        if !background {
            crate::activate(app, "local-player");
        }
        return Ok(true);
    }
    if let Some(previous) = running.take() {
        let _ = previous.stop().await;
    }
    if let Some(window) = app.get_webview_window("local-player") {
        let _ = window.destroy();
    }
    let folder_changed = folder.is_some();
    if let Some(folder) = folder {
        if !folder.is_dir() {
            return Err("The selected media folder is unavailable".into());
        }
        saved.folder = Some(folder);
    }
    if saved.folder.is_none()
        && saved.webdav.is_empty()
        && saved.recordings.is_none()
        && library.is_none()
    {
        return Ok(false);
    }
    let web = std::env::var_os("NERDFLIX_HYBRID_WEB")
        .map(PathBuf::from)
        .or_else(|| app.path().resource_dir().ok().map(|dir| dir.join("web")))
        .filter(|dir| dir.join("index.html").is_file() && dir.join("app.js").is_file())
        .ok_or("Nerdflix web files are missing. Reinstall Nerdflix.")?;
    let LocalLibrary {
        host,
        origin,
        device,
        scan_failed,
    } = start_library(
        &data,
        web,
        saved.folder.as_deref(),
        saved.recordings.as_deref(),
    )
    .await?;
    let failed_webdav = saved
        .restore_webdav(
            &host,
            library.as_ref().map(|source| source.address.as_str()),
        )
        .await;
    let settings_changed = folder_changed || library.is_some();
    if let Some(library) = library {
        if let Err(message) = library.index(&host).await {
            let _ = host.stop().await;
            return Err(message);
        }
        saved.remember_webdav(library);
    }
    if settings_changed {
        if let Err(message) = crate::sharing_resume::save(&path, &saved).await {
            let _ = host.stop().await;
            return Err(message);
        }
    }
    let url = reqwest::Url::parse(&origin).map_err(|_| "Invalid local listener")?;
    let allowed = url.origin();
    // Scoped playback only, initialized inside the dedicated loopback origin.
    // There is no local capability for this webview label.
    let initialize = format!(
        "if (location.origin === {}) localStorage.setItem('hmp_token', {}); {} {}",
        serde_json::json!(origin),
        serde_json::json!(device),
        crate::HOST_SETTINGS_LAUNCHER,
        crate::browser::BROWSER_LAUNCHER,
    );
    let settings = app.clone();
    let view = WebviewWindowBuilder::new(app, "local-player", WebviewUrl::External(url))
        .title("Nerdflix / This device")
        .visible(!background)
        .inner_size(1200.0, 760.0)
        .data_directory(data.join("webview"))
        .initialization_script(initialize)
        .on_navigation(move |url| {
            if url.host_str() == Some("open") {
                match url.scheme() {
                    "nerdflix-browser" => {
                        if let Some((_, address)) =
                            url.query_pairs().find(|(name, _)| name == "url")
                        {
                            crate::browser::open_for(&settings, "local-player", &address);
                        }
                    }
                    "nerdflix-host-settings" => crate::show_server_settings(&settings),
                    "nerdflix-libraries" => {
                        crate::show_setup_view(&settings, "nerdflix-all-libraries");
                    }
                    _ => {}
                }
            }
            url.origin() == allowed
        })
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build();
    match view {
        Ok(window) => {
            crate::wake::watch_playback(&window);
            *running = Some(host);
            if !background {
                let _ = remember_sharing(app, None).await;
            }
            if !background && (scan_failed || failed_webdav > 0) {
                app.dialog()
                    .message("Some media sources could not be refreshed. Their indexed titles and history are still saved.")
                    .title("Local library")
                    .show(|_| {});
            }
            Ok(true)
        }
        Err(_) => {
            let _ = host.stop().await;
            Err("The local library window could not be opened".into())
        }
    }
}

async fn start_library(
    data: &Path,
    web: PathBuf,
    folder: Option<&Path>,
    recordings: Option<&Path>,
) -> Result<LocalLibrary, String> {
    if !web.join("index.html").is_file() {
        return Err("The chosen web assets directory has no index.html".into());
    }
    tokio::fs::create_dir_all(data)
        .await
        .map_err(|_| "Could not create the private host directory")?;
    let saved = credentials(data).await?;
    let fallback = data.join("media");
    let available = folder.filter(|path| path.is_dir());
    if available.is_none() {
        tokio::fs::create_dir_all(&fallback)
            .await
            .map_err(|_| "Could not create the private media directory")?;
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|_| "Could not prepare the first scan")?;
    let mut config =
        nerdflix_server::ServerConfig::local(data.to_owned(), web, available.unwrap_or(&fallback));
    config.admin_token = Some(saved.admin.clone());
    config.local_device_token = Some(saved.device.clone());
    config.recording_dir = recordings.map(Path::to_owned);
    if let Some((ffmpeg, ffprobe)) = nerdflix_agent::media_tools() {
        config = config.with_ffmpeg(ffmpeg, ffprobe);
    }
    if let Some(folder) = recordings {
        config.storage = crate::recording_playback::RecordingPlayback::new(data, folder)
            .ok()
            .map(|provider| {
                std::sync::Arc::new(provider)
                    as std::sync::Arc<dyn nerdflix_server::StorageProvider>
            });
    }
    let host = nerdflix_server::start(config)
        .await
        .map_err(|_| "Could not start the private host")?;
    let origin = format!("http://{}", host.status().address);
    let scan_failed = if available.is_some() {
        !client
            .post(format!("{origin}/api/scan"))
            .bearer_auth(saved.admin)
            .json(&serde_json::json!({}))
            .send()
            .await
            .is_ok_and(|response| response.status().is_success())
    } else {
        folder.is_some()
    };
    Ok(LocalLibrary {
        host,
        origin,
        device: saved.device,
        scan_failed,
    })
}

#[cfg(test)]
#[test]
#[ignore = "requires a loopback HDHomeRun fixture with an H.264/AAC transport stream"]
fn windows_local_dvr_offers_seekable_mp4() {
    tauri::async_runtime::block_on(async {
        use serde_json::{Value, json};
        use std::time::{Duration, SystemTime, UNIX_EPOCH};

        let fixture = std::env::var("NERDFLIX_TEST_TUNER").expect("loopback fixture URL");
        assert!(fixture.starts_with("http://127.0.0.1:"));
        let root = tempfile::tempdir().unwrap();
        let web = root.path().join("web");
        let recordings = root.path().join("recordings");
        let data = root.path().join("data");
        std::fs::create_dir(&web).unwrap();
        std::fs::create_dir(&recordings).unwrap();
        std::fs::write(web.join("index.html"), "fixture").unwrap();
        let LocalLibrary {
            host,
            origin,
            device,
            ..
        } = start_library(&data, web, None, Some(&recordings))
            .await
            .unwrap();
        let admin = credentials(&data).await.unwrap().admin;
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(32))
            .build()
            .unwrap();
        let source: Value = client
            .post(format!("{origin}/api/live/sources"))
            .bearer_auth(&admin)
            .json(&json!({"type":"hdhomerun","name":"Fixture tuner","url":fixture}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let source_id = source["id"].as_i64().unwrap();
        client
            .post(format!("{origin}/api/live/sources/{source_id}/refresh"))
            .bearer_auth(&admin)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        let start = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        client.post(format!("{origin}/api/recordings"))
            .bearer_auth(&admin)
            .json(&json!({"channelId":1,"title":"Windows DVR fixture","start":start,"stop":start+6500}))
            .send().await.unwrap().error_for_status().unwrap();

        tokio::time::timeout(Duration::from_secs(12), async {
            loop {
                let result: Value = client
                    .get(format!("{origin}/api/recordings"))
                    .bearer_auth(&admin)
                    .send()
                    .await
                    .unwrap()
                    .error_for_status()
                    .unwrap()
                    .json()
                    .await
                    .unwrap();
                let recording = &result["recordings"][0];
                assert_ne!(recording["status"], "failed", "{recording}");
                if recording["status"] == "done" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
        })
        .await
        .unwrap();
        let library: Value = client
            .get(format!("{origin}/api/movies"))
            .bearer_auth(&device)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let media_id = library["items"][0]["id"].as_i64().unwrap();
        let offer: Value = client
            .post(format!("{origin}/api/media/{media_id}/playback"))
            .bearer_auth(&device)
            .json(&json!({"caps":{"containers":["mp4"],"video":["h264"],"audio":["aac"]}}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(offer["conversion"], "transcode");
        let mp4_url = format!("{origin}{}", offer["url"].as_str().unwrap());
        let header = client
            .get(&mp4_url)
            .header("Range", "bytes=0-127")
            .send()
            .await
            .unwrap();
        assert_eq!(header.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(header.headers()["content-type"], "video/mp4");
        assert_eq!(&header.bytes().await.unwrap()[4..8], b"ftyp");
        let offset = client
            .get(&mp4_url)
            .header("Range", "bytes=1024-1039")
            .send()
            .await
            .unwrap();
        assert_eq!(offset.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert!(
            offset.headers()["content-range"]
                .to_str()
                .unwrap()
                .starts_with("bytes 1024-1039/")
        );
        assert_eq!(offset.bytes().await.unwrap().len(), 16);
        host.stop().await.unwrap();
    });
}

pub async fn stop(app: &AppHandle) {
    let state = app.state::<LocalHost>();
    let mut state = state.0.lock().await;
    if let Err(message) = stop_host(app, &mut state).await {
        show_error(app, message);
    }
}

async fn stop_host(app: &AppHandle, state: &mut State) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("local-player") {
        let _ = window.destroy();
    }
    if let Some(host) = state.host.take() {
        host.stop()
            .await
            .map_err(|_| "Could not stop the local host cleanly.")?;
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn windows_local_library_indexes_and_streams_selected_folder() {
    tauri::async_runtime::block_on(async {
        let root =
            std::env::temp_dir().join(format!("nerdflix-local-fixture-{}", rand::random::<u128>()));
        std::fs::create_dir(&root).unwrap();
        struct Fixture(PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let fixture = Fixture(root);
        let media = fixture.0.join("media");
        let web = fixture.0.join("web");
        std::fs::create_dir(&media).unwrap();
        std::fs::create_dir(&web).unwrap();
        std::fs::write(web.join("index.html"), "fixture").unwrap();
        std::fs::write(media.join("Windows fixture.mp4"), b"0123456789").unwrap();

        let data = fixture.0.join("host");
        std::fs::create_dir(&data).unwrap();
        let sources = data.join("sources.bin");
        let mut saved = SavedSources {
            folder: Some(media.clone()),
            ..Default::default()
        };
        for address in [
            "http://192.168.1.20:80/Movies",
            "http://192.168.1.20/Movies/",
        ] {
            let mut dav = LocalWebDav {
                address: address.into(),
                username: "viewer".into(),
                password: "fixture-webdav-protected".into(),
            };
            dav.normalize().unwrap();
            saved.remember_webdav(dav);
        }
        assert_eq!(saved.webdav.len(), 1);
        let updating = saved.webdav[0].address.clone();
        saved.remember_webdav(LocalWebDav {
            address: "http://127.0.0.1/invalid/".into(),
            username: String::new(),
            password: String::new(),
        });
        crate::sharing_resume::save(&sources, &saved).await.unwrap();
        let ciphertext = std::fs::read(&sources).unwrap();
        assert!(
            !ciphertext
                .windows(b"fixture-webdav-protected".len())
                .any(|bytes| bytes == b"fixture-webdav-protected")
        );
        let saved: SavedSources = crate::sharing_resume::load(&sources)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.folder.as_deref(), Some(media.as_path()));
        assert_eq!(saved.webdav[0].password, "fixture-webdav-protected");

        let local = start_library(&data, web.clone(), saved.folder.as_deref(), None)
            .await
            .unwrap();
        assert!(!local.scan_failed);
        assert_eq!(saved.restore_webdav(&local.host, Some(&updating)).await, 1);
        assert!(local.host.status().address.ip().is_loopback());
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .unwrap();
        let offer: serde_json::Value = client
            .post(format!("{}/api/media/1/playback", local.origin))
            .bearer_auth(&local.device)
            .json(&serde_json::json!({}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(offer["mode"], "direct");
        let range = client
            .get(format!(
                "{}{}",
                local.origin,
                offer["url"].as_str().unwrap()
            ))
            .header("Range", "bytes=2-5")
            .send()
            .await
            .unwrap();
        assert_eq!(range.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(range.bytes().await.unwrap().as_ref(), b"2345");
        let id = local.host.status().host_id;
        let addr = local.host.status().address;
        local.host.stop().await.unwrap();
        assert!(tokio::net::TcpStream::connect(addr).await.is_err());
        let reopened = start_library(&data, web, saved.folder.as_deref(), None)
            .await
            .unwrap();
        assert_eq!(reopened.host.status().host_id, id);
        assert_eq!(reopened.device, local.device);
        reopened.host.stop().await.unwrap();
    });
}

#[cfg(test)]
#[test]
fn guests_pair_to_one_separate_profile() {
    tauri::async_runtime::block_on(async {
        let root = tempfile::tempdir().unwrap();
        let web = root.path().join("web");
        let data = root.path().join("data");
        std::fs::create_dir(&web).unwrap();
        std::fs::write(web.join("index.html"), "fixture").unwrap();
        let library = start_library(&data, web, None, None).await.unwrap();
        let admin = LocalAdmin {
            origin: library.origin.clone(),
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            credentials: credentials(&data).await.unwrap(),
        };
        let guest = admin.guest_profile().await.unwrap();
        assert_ne!(guest, 1, "a guest must not share the owner's history");
        assert_eq!(admin.guest_profile().await.unwrap(), guest);
        assert_eq!(admin.profiles().await.unwrap().len(), 2);
        library.host.stop().await.unwrap();
    });
}

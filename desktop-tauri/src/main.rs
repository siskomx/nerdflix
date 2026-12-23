#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod browser;
mod combined;
mod device;
mod disc;
mod helper_tools;
mod legacy;
#[cfg(all(windows, feature = "hybrid-host"))]
mod local_host;
#[cfg(windows)]
mod network;
#[cfg(all(windows, feature = "hybrid-host"))]
mod recording_playback;
mod server_registry;
mod sharing;
mod sharing_resume;
#[cfg(windows)]
mod shortcuts;
mod updates;
mod upload;
#[cfg(windows)]
mod wake;

use std::{path::PathBuf, time::Duration};

use nerdflix_client::{Endpoints, http_origin, pick_endpoint};
use reqwest::{Client, Url};
use server_registry::{Library, Registry};
use tauri::{
    AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    webview::NewWindowResponse,
};

struct Connection {
    client: Client,
    config: PathBuf,
    web_data: PathBuf,
    independent_servers: bool,
    active_remote: std::sync::Mutex<Option<String>>,
    guard: tokio::sync::Mutex<()>,
}

impl Connection {
    async fn reachable(&self, base: &str) -> bool {
        match self
            .client
            .get(format!("{base}/api/health"))
            .timeout(Duration::from_millis(2500))
            .send()
            .await
        {
            Ok(response) if response.status().is_success() => response
                .json::<serde_json::Value>()
                .await
                .is_ok_and(|body| body["ok"] == true),
            _ => false,
        }
    }

    async fn saved(&self) -> Vec<String> {
        tokio::fs::read(&self.config)
            .await
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    /// The address to use for a library now. An open player keeps its address while that works.
    // ponytail: a home address is only recognised by its answer to /api/health, as in the Android apps.
    async fn settle(&self, app: &AppHandle, library: &Library) -> Option<String> {
        if (!library.has_alternates() || app.get_webview_window(&library.window_label()).is_some())
            && self.reachable(&library.origin).await
        {
            return Some(library.origin.clone());
        }
        pick_endpoint(
            &library.addresses(),
            Duration::from_millis(2500),
            |base| async move { self.reachable(&base).await },
        )
        .await
    }

    async fn registry(&self) -> Result<Registry, String> {
        Registry::load(&self.config)
            .await
            .map_err(|e| format!("Could not read the library registry. {e}"))
    }
}

/// Closes a player that shows an address its library no longer uses.
async fn close_stale(app: &AppHandle, library: &Library) -> Result<(), String> {
    let Some(player) = app.get_webview_window(&library.window_label()) else {
        return Ok(());
    };
    if player
        .url()
        .is_ok_and(|url| url.origin().ascii_serialization() == library.origin)
    {
        return Ok(());
    }
    player.destroy().map_err(|e| e.to_string())?;
    // The event loop removes the window a moment later. A new one needs its label.
    for _ in 0..40 {
        if app.get_webview_window(&library.window_label()).is_none() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err("The previous player did not close. Try again.".into())
}

fn external(url: &Url) {
    if matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
    {
        let _ = open::that_detached(url.as_str());
    }
}

fn local_document(url: &Url, path: &str) -> bool {
    let bundled_origin = matches!(
        (url.scheme(), url.host_str()),
        ("http" | "https", Some("tauri.localhost")) | ("tauri", Some("localhost"))
    );
    bundled_origin
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && (url.path() == path || (path == "/index.html" && url.path() == "/"))
}

fn address(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    let full = if raw.contains("://") {
        raw.to_owned()
    } else {
        format!("http://{raw}")
    };
    let url = Url::parse(&full).map_err(|_| "Enter a valid Nerdflix server address.".to_owned())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Enter the server address without a user name or password.".into());
    }
    http_origin(&full).ok_or_else(|| "Use an HTTP or HTTPS address.".to_owned())
}

#[tauri::command]
async fn connect(
    app: AppHandle,
    window: WebviewWindow,
    connection: State<'_, Connection>,
    address: Option<String>,
) -> Result<(), String> {
    if window.label() != "setup" {
        return Err("Open the local connection window.".into());
    }
    let _guard = connection.guard.lock().await;
    if connection.independent_servers {
        let primary = match address {
            Some(raw) => self::address(&raw)?,
            None if window.is_visible().unwrap_or(false) => {
                let registry = connection.registry().await?;
                let Some(library) = registry.libraries().first() else {
                    return Ok(());
                };
                library.origin.clone()
            }
            None => return Ok(()),
        };
        return connect_addresses(&app, &window, &connection, vec![primary]).await;
    }
    let saved = connection.saved().await;
    let addresses = match address {
        Some(raw) => {
            let origin = self::address(&raw)?;
            if saved.contains(&origin) {
                std::iter::once(origin.clone())
                    .chain(saved.into_iter().filter(|value| value != &origin))
                    .collect()
            } else {
                vec![origin]
            }
        }
        None if saved.is_empty() => return Ok(()),
        None if !window.is_visible().unwrap_or(false) => return Ok(()),
        None => saved,
    };
    connect_addresses(&app, &window, &connection, addresses).await
}

#[tauri::command]
async fn remembered_servers(
    window: WebviewWindow,
    connection: State<'_, Connection>,
) -> Result<Vec<Library>, String> {
    if window.label() != "setup" {
        return Err("Open the local connection window.".into());
    }
    if connection.independent_servers {
        let _guard = connection.guard.lock().await;
        if !allows_remote_libraries(window.app_handle()).await {
            return Ok(Vec::new());
        }
        Ok(connection.registry().await?.libraries().to_vec())
    } else {
        Ok(Vec::new())
    }
}

#[tauri::command]
async fn manage_saved_library(
    app: AppHandle,
    window: WebviewWindow,
    connection: State<'_, Connection>,
    id: String,
    label: Option<String>,
    addresses: Option<Vec<String>>,
) -> Result<(), String> {
    if !connection.independent_servers
        || window.label() != "setup"
        || !window
            .url()
            .is_ok_and(|url| local_document(&url, "/index.html"))
    {
        return Err("Open the local connection window.".into());
    }
    let _guard = connection.guard.lock().await;
    let mut registry = connection.registry().await?;
    let forgotten = if let Some(label) = label {
        registry.rename(&id, &label)?;
        None
    } else if let Some(addresses) = addresses {
        let addresses = addresses.iter().map(|raw| address(raw));
        registry.set_alternates(&id, addresses.collect::<Result<_, _>>()?)?;
        None
    } else {
        Some(registry.forget(&id).ok_or("Choose a saved library.")?)
    };
    registry
        .save(&connection.config)
        .await
        .map_err(|e| e.to_string())?;
    if let Some(library) = forgotten {
        let label = library.window_label();
        {
            let mut active = connection.active_remote.lock().unwrap();
            if active.as_deref() == Some(label.as_str()) {
                active.take();
            }
        }
        if let Some(player) = app.get_webview_window(&label) {
            player.destroy().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum LocalLibraryAction {
    Browser,
    Status,
    Open,
    Stop,
    Scan,
    Live,
    Music,
    Webdav,
    Recordings,
    Tuner,
}

#[derive(serde::Deserialize, serde::Serialize)]
struct LocalWebDav {
    address: String,
    username: String,
    password: String,
}

#[derive(serde::Deserialize)]
struct LocalTuner {
    url: String,
    guide: Option<String>,
}

#[tauri::command]
async fn local_library(
    window: WebviewWindow,
    action: LocalLibraryAction,
    webdav: Option<LocalWebDav>,
    tuner: Option<LocalTuner>,
) -> Result<bool, String> {
    if window.label() != "setup"
        || !window
            .url()
            .is_ok_and(|url| local_document(&url, "/index.html"))
    {
        return Err("Open the local connection window.".into());
    }
    if matches!(action, LocalLibraryAction::Browser) {
        browser::open(window.app_handle(), "https://duckduckgo.com/");
        return Ok(true);
    }
    #[cfg(all(windows, feature = "hybrid-host"))]
    {
        let app = window.app_handle();
        if app.try_state::<local_host::LocalHost>().is_some() {
            match action {
                LocalLibraryAction::Browser => unreachable!(),
                LocalLibraryAction::Status => {
                    return Ok(app.get_webview_window("local-player").is_some());
                }
                LocalLibraryAction::Open => local_host::show(app).await?,
                LocalLibraryAction::Stop => {
                    local_host::forget_sharing(app).await;
                    local_host::stop(app).await
                }
                LocalLibraryAction::Scan => local_host::scan(app).await?,
                LocalLibraryAction::Live => local_host::open_section(app, "/tv").await?,
                LocalLibraryAction::Music => local_host::open_section(app, "/music").await?,
                LocalLibraryAction::Webdav => {
                    local_host::add_webdav(app, webdav.ok_or("Enter the WebDAV library address.")?)
                        .await?;
                }
                LocalLibraryAction::Recordings => local_host::choose_recordings(app),
                LocalLibraryAction::Tuner => {
                    local_host::add_tuner(app, tuner.ok_or("Enter the tuner address.")?).await?
                }
            }
            return Ok(true);
        }
    }
    let _ = (action, webdav, tuner);
    Ok(false)
}

#[tauri::command]
async fn host_settings(
    window: WebviewWindow,
    action: serde_json::Value,
) -> Result<Option<serde_json::Value>, String> {
    if window.label() != "setup"
        || !window
            .url()
            .is_ok_and(|url| local_document(&url, "/index.html"))
    {
        return Err("Open the bundled Nerdflix Settings.".into());
    }
    #[cfg(all(windows, feature = "hybrid-host"))]
    {
        let app = window.app_handle();
        if app.try_state::<local_host::LocalHost>().is_some() {
            let connection = app.state::<Connection>();
            let _guard = connection.guard.lock().await;
            let action = serde_json::from_value(action)
                .map_err(|_| "Check the selected server settings.")?;
            let state = local_host::settings(app, action).await?;
            return serde_json::to_value(state)
                .map(Some)
                .map_err(|_| "Unable to read server settings.".into());
        }
    }
    let _ = action;
    Ok(None)
}

async fn allows_remote_libraries(app: &AppHandle) -> bool {
    #[cfg(all(windows, feature = "hybrid-host"))]
    if let Some(state) = app.try_state::<local_host::LocalHost>() {
        return state.mode().await != local_host::HostMode::Server;
    }
    let _ = app;
    true
}

#[tauri::command]
async fn find_servers(
    window: WebviewWindow,
    connection: State<'_, Connection>,
) -> Result<Vec<String>, String> {
    if window.label() != "setup" {
        return Err("Open the local connection window.".into());
    }
    let saved_ports: Vec<u16> = match connection.registry().await {
        Ok(registry) => registry
            .libraries()
            .iter()
            .filter_map(|library| Url::parse(&library.origin).ok()?.port_or_known_default())
            .collect(),
        Err(_) => Vec::new(),
    };
    nerdflix_agent::discover_servers_on(&saved_ports)
        .await
        .map_err(|error| error.to_string())
}

async fn connect_addresses(
    app: &AppHandle,
    window: &WebviewWindow,
    connection: &Connection,
    addresses: Vec<String>,
) -> Result<(), String> {
    if connection.independent_servers {
        if !allows_remote_libraries(app).await {
            return Err(
                "Select Client only or Mesh in Nerdflix Settings to connect to a paired library."
                    .into(),
            );
        }
        let primary = addresses.first().ok_or("Choose a server address.")?;
        let mut registry = connection.registry().await?;
        let found = match registry.find(primary) {
            Some(library) => connection.settle(app, library).await,
            None => connection
                .reachable(primary)
                .await
                .then(|| primary.to_owned()),
        }
        .ok_or("The selected server could not be reached.")?;
        let library = registry.select(&found);
        close_stale(app, &library).await?;
        registry
            .save(&connection.config)
            .await
            .map_err(|e| e.to_string())?;
        let label = library.window_label();
        let player = match app.get_webview_window(&label) {
            Some(player) => player,
            None => {
                let directory = library.browser_directory(&connection.web_data);
                tokio::fs::create_dir_all(&directory)
                    .await
                    .map_err(|e| e.to_string())?;
                build_player(
                    app,
                    &label,
                    &library.label,
                    &library.origin,
                    directory,
                    true,
                )
                .map_err(|e| e.to_string())?
            }
        };
        player.show().map_err(|e| e.to_string())?;
        player.unminimize().map_err(|e| e.to_string())?;
        let previous = connection
            .active_remote
            .lock()
            .unwrap()
            .replace(label.clone());
        if let Some(previous) = previous.filter(|previous| previous != &label)
            && let Some(previous) = app.get_webview_window(&previous)
        {
            let _ = previous.hide();
        }
        window.hide().map_err(|e| e.to_string())?;
        return player.set_focus().map_err(|e| e.to_string());
    }
    let primary = pick_endpoint(&addresses, Duration::from_millis(2500), |base| async move {
        connection.reachable(&base).await
    })
    .await
    .ok_or("The server could not be reached. Check its address and try again.")?;
    let mut known = vec![primary.clone()];
    for candidate in addresses {
        if !known.contains(&candidate) {
            known.push(candidate);
        }
    }
    if let Ok(response) = connection
        .client
        .get(format!("{primary}/api/endpoints"))
        .timeout(Duration::from_millis(1500))
        .send()
        .await
        && let Ok(advertised) = response.json::<Endpoints>().await
    {
        for candidate in [Some(advertised.lan), advertised.direct]
            .into_iter()
            .flatten()
        {
            if let Ok(origin) = self::address(&candidate)
                && !known.contains(&origin)
            {
                known.push(origin);
            }
        }
    }
    show_connected(app, window, connection, &primary, &known).await
}

async fn show_connected(
    app: &AppHandle,
    window: &WebviewWindow,
    connection: &Connection,
    primary: &str,
    known: &[String],
) -> Result<(), String> {
    if let Some(player) = app.get_webview_window("player") {
        player.destroy().map_err(|e| e.to_string())?;
    }
    let player = build_player(
        app,
        "player",
        "Nerdflix Desktop Preview",
        primary,
        connection.web_data.clone(),
        true,
    )
    .map_err(|e| e.to_string())?;
    let pending = connection.config.with_extension("tmp");
    let data = serde_json::to_vec(known).map_err(|e| e.to_string())?;
    tokio::fs::write(&pending, data)
        .await
        .map_err(|_| "Connected, but saving the server address failed.")?;
    tokio::fs::rename(pending, &connection.config)
        .await
        .map_err(|_| "Connected, but saving the server address failed.")?;
    window.hide().map_err(|e| e.to_string())?;
    player.set_focus().map_err(|e| e.to_string())
}

fn build_player(
    app: &AppHandle,
    label: &str,
    title: &str,
    server: &str,
    data: PathBuf,
    visible: bool,
) -> tauri::Result<WebviewWindow> {
    let url = Url::parse(server).expect("validated origin");
    let origin = url.origin();
    let launcher = app.clone();
    let browser_owner = label.to_owned();
    let share_origin = server.to_owned();
    let host_settings = has_host_settings(app);
    let initialize = format!(
        "{}{}{}{}",
        browser::DEVICE_LAUNCHER,
        browser::BROWSER_LAUNCHER,
        SHARE_LAUNCHER,
        if host_settings {
            HOST_SETTINGS_LAUNCHER
        } else {
            ""
        }
    );
    let player = WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
        .initialization_script(initialize)
        .visible(visible)
        .title(title)
        .data_directory(data)
        .inner_size(1200.0, 760.0)
        .on_navigation(move |url| {
            if url.origin() == origin {
                return true;
            }
            if url.host_str() == Some("open") {
                match url.scheme() {
                    "nerdflix-device" => {
                        show_local(&launcher, "device-library", "On this device");
                        return false;
                    }
                    "nerdflix-browser" => {
                        if let Some((_, address)) =
                            url.query_pairs().find(|(name, _)| name == "url")
                        {
                            browser::open_for(&launcher, &browser_owner, &address);
                        }
                        return false;
                    }
                    "nerdflix-share" => {
                        if let Some((_, key)) = url.query_pairs().find(|(name, _)| name == "key") {
                            let app = launcher.clone();
                            let origin = share_origin.clone();
                            let key = key.into_owned();
                            tauri::async_runtime::spawn(async move {
                                sharing::receive_key(&app, &origin, key).await;
                            });
                        }
                        return false;
                    }
                    "nerdflix-host-settings" if host_settings => {
                        show_server_settings(&launcher);
                        return false;
                    }
                    "nerdflix-libraries" if host_settings => {
                        show_setup_view(&launcher, "nerdflix-all-libraries");
                        return false;
                    }
                    _ => {}
                }
            }
            external(url);
            false
        })
        .on_new_window(|url, _| {
            external(&url);
            NewWindowResponse::Deny
        })
        .build()?;
    #[cfg(windows)]
    {
        wake::watch_playback(&player);
        network::watch_navigation(&player, app.clone(), server.to_owned());
        shortcuts::register(&player, app.clone());
    }
    Ok(player)
}

fn activate(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

const SHARE_LAUNCHER: &str = r#"
if (window === window.top) {
    window.NerdflixShare = Object.freeze({
        give(key) { if (navigator.userActivation.isActive) location.href = "nerdflix-share://open?key=" + encodeURIComponent(key); }
    });
}
"#;

const HOST_SETTINGS_LAUNCHER: &str = r#"
if (window === window.top) {
    window.NerdflixHostSettings = Object.freeze({
        open() { if (navigator.userActivation.isActive) location.href = "nerdflix-host-settings://open"; }
    });
    window.NerdflixLibraries = Object.freeze({
        open() { if (navigator.userActivation.isActive) location.href = "nerdflix-libraries://open"; }
    });
}
"#;

fn has_host_settings(app: &AppHandle) -> bool {
    #[cfg(all(windows, feature = "hybrid-host"))]
    return app.try_state::<local_host::LocalHost>().is_some();
    #[cfg(not(all(windows, feature = "hybrid-host")))]
    {
        let _ = app;
        false
    }
}

fn show_server_settings(app: &AppHandle) {
    show_setup_view(app, "nerdflix-server-settings");
}

fn show_setup_view(app: &AppHandle, event: &str) {
    activate(app, "setup");
    if let Some(window) = app.get_webview_window("setup") {
        let _ = window.eval(format!(
            "window.dispatchEvent(new Event({}))",
            serde_json::json!(event)
        ));
    }
}

pub(crate) fn show_local(app: &AppHandle, label: &'static str, title: &'static str) {
    if app.get_webview_window(label).is_some() {
        activate(app, label);
        return;
    }
    let app = app.clone();
    // WebView2 window creation from a menu callback must not block the event loop.
    tauri::async_runtime::spawn(async move {
        let data = app.state::<Connection>().web_data.clone();
        let document = format!("{label}.html");
        let path = format!("/{document}");
        if let Err(error) = WebviewWindowBuilder::new(&app, label, WebviewUrl::App(document.into()))
            .title(title)
            .inner_size(520.0, 450.0)
            .data_directory(data)
            .on_navigation(move |url| local_document(url, &path))
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .build()
        {
            eprintln!("Could not open {title}: {error}");
        }
    });
}

fn open_requested_windows(app: &AppHandle, args: impl Iterator<Item = String>) -> bool {
    let mut opened = false;
    for arg in args {
        match arg.as_str() {
            "--upload" => show_local(app, "upload", "Add to library"),
            "--share" => show_local(app, "sharing", "Share a tuner or folder"),
            _ => continue,
        }
        opened = true;
    }
    opened
}

fn show_main(app: &AppHandle) {
    let remote = app
        .state::<Connection>()
        .active_remote
        .lock()
        .unwrap()
        .clone();
    if let Some(label) = remote.filter(|label| app.get_webview_window(label).is_some()) {
        activate(app, &label);
        return;
    }
    let label = if app.get_webview_window("player").is_some() {
        "player"
    } else if app.get_webview_window("local-player").is_some() {
        "local-player"
    } else {
        "setup"
    };
    activate(app, label);
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if !open_requested_windows(app, args.into_iter().skip(1)) {
                show_main(app);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(upload::Active::default())
        .manage(browser::Browser::default())
        .manage(device::LocalDevice::default())
        .manage(helper_tools::Installer::default())
        .manage(sharing::State::default())
        .invoke_handler(tauri::generate_handler![
            connect,
            browser::browser_control,
            find_servers,
            remembered_servers,
            combined::combined_library,
            combined::combined_batch,
            combined::combined_sources,
            device::device_library,
            manage_saved_library,
            local_library,
            host_settings,
            legacy::import_electron_server,
            upload::upload_libraries,
            upload::upload_files,
            upload::upload_disc_sources,
            helper_tools::helper_status,
            helper_tools::install_helper,
            upload::upload_disc_titles,
            upload::upload_disc,
            upload::cancel_upload,
            sharing::share_start,
            sharing::share_status,
            sharing::share_stop,
            sharing::share_ask,
            sharing::share_wait,
            sharing::share_take_key,
            sharing::share_find_tuners,
            sharing::share_pick,
            sharing::share_remove
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| {
            let config_dir = std::env::var_os("NERDFLIX_DESKTOP_PROFILE")
                .map(PathBuf::from)
                .unwrap_or(app.path().app_config_dir()?);
            let web_data = config_dir.join("webview");
            std::fs::create_dir_all(&web_data)?;
            app.manage(Connection {
                client: Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .connect_timeout(Duration::from_secs(3))
                    .build()?,
                config: config_dir.join("servers.json"),
                web_data: web_data.clone(),
                independent_servers: app.config().identifier == "local.nerdflix.desktop.hybrid",
                active_remote: std::sync::Mutex::default(),
                guard: tokio::sync::Mutex::new(()),
            });
            let show = MenuItem::with_id(app, "show", "Show Nerdflix", true, None::<&str>)?;
            #[cfg(all(windows, feature = "hybrid-host"))]
            if local_host::enabled(app) {
                app.manage(local_host::LocalHost::load(app.handle()));
            }
            let setup_title = if has_host_settings(app.handle()) {
                "Settings · Servers"
            } else {
                "Switch server"
            };
            let setup = MenuItem::with_id(app, "setup", setup_title, true, None::<&str>)?;
            let add = MenuItem::with_id(app, "upload", "Add to library", true, None::<&str>)?;
            let share = MenuItem::with_id(
                app,
                "sharing",
                "Share a tuner or folder",
                true,
                None::<&str>,
            )?;
            let disc = MenuItem::with_id(app, "disc", "Play a disc…", true, None::<&str>)?;
            let local_device =
                MenuItem::with_id(app, "device-library", "On this device", true, None::<&str>)?;
            let browser = MenuItem::with_id(app, "browser", "Browser", true, None::<&str>)?;
            let updates = MenuItem::with_id(
                app,
                "updates",
                "Check for preview updates",
                true,
                None::<&str>,
            )?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &show,
                    &setup,
                    &add,
                    &share,
                    &disc,
                    &local_device,
                    &browser,
                    &updates,
                    &quit,
                ],
            )?;
            if has_host_settings(app.handle()) {
                let all =
                    MenuItem::with_id(app, "all-libraries", "All libraries", true, None::<&str>)?;
                menu.insert(&all, 2)?;
            }
            updates::check_quietly(app.handle());
            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Nerdflix Desktop Preview")
                .on_menu_event(|app, item| match item.id().as_ref() {
                    "show" => show_main(app),
                    "setup" => show_server_settings(app),
                    "all-libraries" => show_setup_view(app, "nerdflix-all-libraries"),
                    "upload" => show_local(app, "upload", "Add to library"),
                    "sharing" => show_local(app, "sharing", "Share a tuner or folder"),
                    "disc" => disc::choose(app),
                    "device-library" => show_local(app, "device-library", "On this device"),
                    "browser" => browser::open(app, "https://duckduckgo.com/"),
                    "updates" => updates::check(app),
                    "quit" => {
                        #[cfg(all(windows, feature = "hybrid-host"))]
                        if app.try_state::<local_host::LocalHost>().is_some() {
                            let handle = app.clone();
                            tauri::async_runtime::spawn(async move {
                                local_host::stop(&handle).await;
                                handle.exit(0);
                            });
                            return;
                        }
                        app.exit(0)
                    }
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            let setup = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "setup")
                .expect("local setup configuration");
            // Windows starts the app this way. It stays in the tray and shares.
            let background = std::env::args().any(|arg| arg == "--background");
            WebviewWindowBuilder::from_config(app, setup)?
                .visible(!background)
                .data_directory(web_data)
                .on_navigation(|url| local_document(url, "/index.html"))
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            tauri::async_runtime::spawn(sharing::resume_saved(app.handle().clone()));
            #[cfg(all(windows, feature = "hybrid-host"))]
            tauri::async_runtime::spawn(local_host::resume(app.handle().clone()));
            if std::env::var_os("NERDFLIX_TEST_DISABLE_DISC_WATCH").is_none() {
                disc::watch(app.handle().clone());
            }
            open_requested_windows(app.handle(), std::env::args().skip(1));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("start Nerdflix Desktop Preview");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn privileged_windows_stay_on_their_bundled_documents() {
        for (url, path, allowed) in [
            ("http://tauri.localhost/", "/index.html", true),
            ("http://tauri.localhost/index.html", "/index.html", true),
            ("https://tauri.localhost/upload.html", "/upload.html", true),
            ("tauri://localhost/sharing.html", "/sharing.html", true),
            ("http://127.0.0.1:8080/index.html", "/index.html", false),
            (
                "http://tauri.localhost:8080/upload.html",
                "/upload.html",
                false,
            ),
            ("http://tauri.localhost/sharing.html", "/upload.html", false),
            ("about:blank", "/index.html", false),
        ] {
            assert_eq!(
                local_document(&Url::parse(url).unwrap(), path),
                allowed,
                "{url}"
            );
        }
    }

    #[test]
    fn accepts_lan_hosts_and_rejects_credentials_or_other_schemes() {
        assert_eq!(
            address(" 192.168.1.10:8080 ").unwrap(),
            "http://192.168.1.10:8080"
        );
        assert_eq!(
            address("https://localhost/path#fragment").unwrap(),
            "https://localhost"
        );
        for value in ["file:///tmp/media", "https://user:pass@localhost", ""] {
            assert!(address(value).is_err(), "{value}");
        }
    }
}

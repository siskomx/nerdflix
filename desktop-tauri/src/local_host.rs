use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;

use crate::{LocalTuner, LocalWebDav};

#[derive(Default)]
pub struct LocalHost(tokio::sync::Mutex<Option<nerdflix_server::ServerHandle>>);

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
        && std::env::var_os("NERDFLIX_HYBRID_WEB").is_some()
}

pub fn show(app: &AppHandle) {
    if app.get_webview_window("local-player").is_some() {
        crate::activate(app, "local-player");
    } else {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            match open_host(&handle, None, None).await {
                Ok(true) => {}
                Ok(false) => choose(&handle),
                Err(message) => show_error(&handle, message),
            }
        });
    }
}

pub fn choose(app: &AppHandle) {
    let handle = app.clone();
    let mut picker = app
        .dialog()
        .file()
        .set_title("Select a read-only media folder");
    if let Some(window) = app.get_webview_window("setup") {
        picker = picker.set_parent(&window);
    }
    picker.pick_folder(move |chosen| {
        let Some(folder) = chosen.and_then(|selection| selection.into_path().ok()) else {
            return;
        };
        tauri::async_runtime::spawn(async move {
            if let Err(message) = open_host(&handle, Some(folder), None).await {
                show_error(&handle, message);
            }
        });
    });
}

pub fn choose_recordings(app: &AppHandle) {
    let handle = app.clone();
    let mut picker = app.dialog().file().set_title("Choose a separate writable folder for recordings");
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
    let running = state.0.lock().await;
    if running.as_ref().is_some_and(|host| host.status().running) {
        return Err("Stop the local host before changing the recording folder.".into());
    }
    let data = data_directory(app)?;
    tokio::fs::create_dir_all(&data).await.map_err(|_| "Could not create the private host directory")?;
    let path = data.join("sources.bin");
    let mut saved: SavedSources = crate::sharing_resume::load(&path).await?.unwrap_or_default();
    let chosen = folder.canonicalize().map_err(|_| "The recording folder is unavailable.")?;
    if let Some(root) = saved.folder.as_ref().and_then(|media| media.canonicalize().ok())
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
    let running = state.0.lock().await;
    let status = running.as_ref().map(|host| host.status())
        .filter(|status| status.running && status.capabilities.dvr)
        .ok_or("Choose a recording folder and start the local host first.")?;
    let credentials = credentials(&data_directory(app)?).await?;
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(20)).build().map_err(|_| "Could not configure the tuner.")?;
    let origin = format!("http://{}", status.address);
    let source: serde_json::Value = client.post(format!("{origin}/api/live/sources"))
        .bearer_auth(&credentials.admin)
        .json(&serde_json::json!({"type":"hdhomerun","name":"HDHomeRun","url":tuner.url,"epgUrl":tuner.guide}))
        .send().await.map_err(|_| "Could not add the tuner.")?
        .error_for_status().map_err(|_| "Check the tuner and guide addresses.")?
        .json().await.map_err(|_| "The host did not return the tuner ID.")?;
    let id = source["id"].as_i64().ok_or("The host did not return the tuner ID.")?;
    if !client.post(format!("{origin}/api/live/sources/{id}/refresh")).bearer_auth(&credentials.admin)
        .send().await.is_ok_and(|response| response.status().is_success())
    {
        let _ = client.delete(format!("{origin}/api/live/sources/{id}")).bearer_auth(&credentials.admin).send().await;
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
    open_host(app, None, Some(library)).await.map(|_| ())
}

async fn open_host(
    app: &AppHandle,
    folder: Option<PathBuf>,
    library: Option<LocalWebDav>,
) -> Result<bool, String> {
    let state = app.state::<LocalHost>();
    let mut running = state.0.lock().await;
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
        crate::activate(app, "local-player");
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
    if saved.folder.is_none() && saved.webdav.is_empty() && saved.recordings.is_none() && library.is_none() {
        return Ok(false);
    }
    let web = std::env::var_os("NERDFLIX_HYBRID_WEB")
        .map(PathBuf::from)
        .ok_or("Set NERDFLIX_HYBRID_WEB to the packaged web assets directory")?;
    let LocalLibrary {
        host,
        origin,
        device,
        scan_failed,
    } = start_library(&data, web, saved.folder.as_deref(), saved.recordings.as_deref()).await?;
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
        "if (location.origin === {}) localStorage.setItem('hmp_token', {});",
        serde_json::json!(origin),
        serde_json::json!(device)
    );
    let view = WebviewWindowBuilder::new(app, "local-player", WebviewUrl::External(url))
        .title("Nerdflix / This device")
        .inner_size(1200.0, 760.0)
        .data_directory(data.join("webview"))
        .initialization_script(initialize)
        .on_navigation(move |url| url.origin() == allowed)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build();
    match view {
        Ok(window) => {
            crate::wake::watch_playback(&window);
            *running = Some(host);
            if scan_failed || failed_webdav > 0 {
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
    if let Some(folder) = recordings {
        config.storage = crate::recording_playback::RecordingPlayback::new(data, folder)
            .ok()
            .map(|provider| std::sync::Arc::new(provider) as std::sync::Arc<dyn nerdflix_server::StorageProvider>);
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
        let LocalLibrary { host, origin, device, .. } =
            start_library(&data, web, None, Some(&recordings)).await.unwrap();
        let admin = credentials(&data).await.unwrap().admin;
        let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(32)).build().unwrap();
        let source: Value = client.post(format!("{origin}/api/live/sources"))
            .bearer_auth(&admin)
            .json(&json!({"type":"hdhomerun","name":"Fixture tuner","url":fixture}))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        let source_id = source["id"].as_i64().unwrap();
        client.post(format!("{origin}/api/live/sources/{source_id}/refresh"))
            .bearer_auth(&admin).send().await.unwrap().error_for_status().unwrap();
        let start = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        client.post(format!("{origin}/api/recordings"))
            .bearer_auth(&admin)
            .json(&json!({"channelId":1,"title":"Windows DVR fixture","start":start,"stop":start+6500}))
            .send().await.unwrap().error_for_status().unwrap();

        tokio::time::timeout(Duration::from_secs(12), async {
            loop {
                let result: Value = client.get(format!("{origin}/api/recordings"))
                    .bearer_auth(&admin).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
                let recording = &result["recordings"][0];
                assert_ne!(recording["status"], "failed", "{recording}");
                if recording["status"] == "done" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
        }).await.unwrap();
        let library: Value = client.get(format!("{origin}/api/movies"))
            .bearer_auth(&device).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        let media_id = library["items"][0]["id"].as_i64().unwrap();
        let offer: Value = client.post(format!("{origin}/api/media/{media_id}/playback"))
            .bearer_auth(&device)
            .json(&json!({"caps":{"containers":["mp4"],"video":["h264"],"audio":["aac"]}}))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(offer["conversion"], "transcode");
        let mp4_url = format!("{origin}{}", offer["url"].as_str().unwrap());
        let header = client.get(&mp4_url).header("Range", "bytes=0-127").send().await.unwrap();
        assert_eq!(header.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(header.headers()["content-type"], "video/mp4");
        assert_eq!(&header.bytes().await.unwrap()[4..8], b"ftyp");
        let offset = client.get(&mp4_url).header("Range", "bytes=1024-1039").send().await.unwrap();
        assert_eq!(offset.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert!(offset.headers()["content-range"].to_str().unwrap().starts_with("bytes 1024-1039/"));
        assert_eq!(offset.bytes().await.unwrap().len(), 16);
        host.stop().await.unwrap();
    });
}

pub async fn stop(app: &AppHandle) {
    let state = app.state::<LocalHost>();
    let mut running = state.0.lock().await;
    if let Some(window) = app.get_webview_window("local-player") {
        let _ = window.destroy();
    }
    if let Some(host) = running.take() {
        let _ = host.stop().await;
    }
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

use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use nerdflix_library_core::browser_filter::{BROWSER_FILTER, HOST_LIST_URL, MAX_HOST_LIST_BYTES};
use tauri::{
    AppHandle, Manager, WebviewUrl,
    webview::{DownloadEvent, NewWindowResponse, PermissionKind, PermissionResponse},
};
use tokio::io::AsyncReadExt;

const LABEL: &str = "isolated-browser";
const HOST_LIST_AGE: Duration = Duration::from_secs(7 * 86_400);

#[derive(Default)]
pub struct Browser {
    owner: std::sync::Mutex<Option<String>>,
    open: tokio::sync::Mutex<()>,
    hosts: tokio::sync::OnceCell<()>,
    shield: Arc<AtomicBool>,
}

fn allowed(url: &str, page: Option<&str>, redirect: bool, shield: bool) -> bool {
    BROWSER_FILTER
        .navigation(url, page, shield, redirect)
        .is_ok()
}

async fn load_hosts(connection: &super::Connection) {
    let path = connection.web_data.join("adhosts.txt");
    if let Ok(file) = tokio::fs::File::open(&path).await {
        let fresh = file
            .metadata()
            .await
            .ok()
            .and_then(|file| file.modified().ok())
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age < HOST_LIST_AGE);
        let mut text = String::new();
        if file
            .take(MAX_HOST_LIST_BYTES as u64 + 1)
            .read_to_string(&mut text)
            .await
            .is_ok()
            && BROWSER_FILTER.replace_hosts(&text) > 0
            && fresh
        {
            return;
        }
    }
    let client = connection.client.clone();
    tauri::async_runtime::spawn(async move { refresh_hosts(client, path).await });
}

async fn refresh_hosts(client: reqwest::Client, path: PathBuf) {
    let downloaded = async {
        let mut response = client
            .get(HOST_LIST_URL)
            .timeout(Duration::from_secs(7))
            .send()
            .await?
            .error_for_status()?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            if bytes.len() + chunk.len() > MAX_HOST_LIST_BYTES {
                return Ok::<_, reqwest::Error>(None);
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(String::from_utf8(bytes).ok())
    }
    .await;
    if let Ok(Some(text)) = downloaded
        && BROWSER_FILTER.replace_hosts(&text) > 0
    {
        let temporary = path.with_extension("new");
        if tokio::fs::write(&temporary, &text).await.is_ok() {
            let _ = tokio::fs::rename(temporary, path).await;
        }
    }
}

pub fn open(app: &AppHandle, raw: &str) {
    let remote = app
        .state::<super::Connection>()
        .active_remote
        .lock()
        .unwrap()
        .clone();
    let owner = remote
        .filter(|label| app.get_webview_window(label).is_some())
        .unwrap_or_else(|| {
            if app.get_webview_window("player").is_some() {
                "player"
            } else {
                "local-player"
            }
            .into()
        });
    open_for(app, &owner, raw);
}

pub fn open_for(app: &AppHandle, label: &str, raw: &str) {
    let Some(url) = nerdflix_library_core::preferences::browser_address(raw) else {
        return;
    };
    let label = label.to_owned();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let browser = app.state::<Browser>();
        let _guard = browser.open.lock().await;
        *browser.owner.lock().unwrap() = Some(label);
        browser
            .hosts
            .get_or_init(|| async { load_hosts(&app.state::<super::Connection>()).await })
            .await;
        if let Err(error) = open_window(&app, url, browser.shield.clone()) {
            eprintln!("Could not open the isolated browser: {error}");
        }
    });
}

#[cfg(not(windows))]
fn open_window(app: &AppHandle, url: tauri::Url, _shield: Arc<AtomicBool>) -> tauri::Result<()> {
    let permitted = |url: &tauri::Url| allowed(url.as_str(), None, false, true);
    if permitted(&url) {
        if let Some(existing) = app.get_webview_window(LABEL) {
            existing.navigate(url)?;
            super::activate(app, LABEL);
        } else {
            let data = app.state::<super::Connection>().web_data.join(LABEL);
            std::fs::create_dir_all(&data)?;
            tauri::WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
                .title("Nerdflix Browser")
                .data_directory(data)
                .inner_size(1100.0, 760.0)
                .on_navigation(permitted)
                .on_permission_request(|_, kind| match kind {
                    PermissionKind::Camera | PermissionKind::Microphone => PermissionResponse::Deny,
                    _ => PermissionResponse::Default,
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(move |_, event| match event {
                    DownloadEvent::Requested { url, .. } => permitted(&url),
                    _ => true,
                })
                .build()?;
        }
    }
    Ok(())
}

#[cfg(windows)]
const CHROME: &str = "browser-toolbar";
#[cfg(windows)]
const CONTENT: &str = "browser-content";
#[cfg(windows)]
const BAR: f64 = 54.0;

#[cfg(windows)]
fn open_window(app: &AppHandle, url: tauri::Url, shield: Arc<AtomicBool>) -> tauri::Result<()> {
    use tauri::{LogicalPosition, LogicalSize, WebviewBuilder, WindowBuilder, WindowEvent};

    let existing = app.get_window(LABEL);
    if existing.is_none() {
        shield.store(true, Ordering::Relaxed);
    }
    if !allowed(url.as_str(), None, false, shield.load(Ordering::Relaxed)) {
        return Ok(());
    }
    if let Some(window) = existing {
        if let Some(content) = app.get_webview(CONTENT) {
            content.navigate(url)?;
            window.show()?;
            window.unminimize()?;
            window.set_focus()?;
        }
        return Ok(());
    }
    let data = app.state::<super::Connection>().web_data.join(LABEL);
    std::fs::create_dir_all(&data)?;
    let window = WindowBuilder::new(app, LABEL)
        .title("Nerdflix Browser")
        .visible(false)
        .inner_size(1100.0, 760.0)
        .min_inner_size(500.0, 300.0)
        .build()?;
    let create = || -> tauri::Result<()> {
        let size = window
            .inner_size()?
            .to_logical::<f64>(window.scale_factor()?);
        let chrome = window.add_child(
            WebviewBuilder::new(CHROME, WebviewUrl::App("browser.html".into()))
                .on_navigation(|url| super::local_document(url, "/browser.html"))
                .on_new_window(|_, _| NewWindowResponse::Deny),
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(size.width, BAR),
        )?;
        let blank = tauri::Url::parse("about:blank").expect("static browser address");
        let policy = shield.clone();
        let download = shield.clone();
        let content = window.add_child(
            WebviewBuilder::new(CONTENT, WebviewUrl::External(blank))
                .data_directory(data)
                .on_navigation(move |url| {
                    url.as_str() == "about:blank"
                        || allowed(url.as_str(), None, false, policy.load(Ordering::Relaxed))
                })
                .on_permission_request(|_, kind| match kind {
                    PermissionKind::Camera | PermissionKind::Microphone => PermissionResponse::Deny,
                    _ => PermissionResponse::Default,
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(move |_, event| match event {
                    DownloadEvent::Requested { url, .. } => {
                        allowed(url.as_str(), None, false, download.load(Ordering::Relaxed))
                    }
                    _ => true,
                }),
            LogicalPosition::new(0.0, BAR),
            LogicalSize::new(size.width, (size.height - BAR).max(1.0)),
        )?;
        attach_webview2_policy(&content, url, shield)?;
        let owner = window.clone();
        window.on_window_event(move |event| {
            if matches!(
                event,
                WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. }
            ) && let (Ok(size), Ok(scale)) = (owner.inner_size(), owner.scale_factor())
            {
                let size = size.to_logical::<f64>(scale);
                let _ = chrome.set_size(LogicalSize::new(size.width, BAR));
                let _ = content.set_position(LogicalPosition::new(0.0, BAR));
                let _ =
                    content.set_size(LogicalSize::new(size.width, (size.height - BAR).max(1.0)));
            }
        });
        window.show()?;
        window.set_focus()
    };
    let result = create();
    if result.is_err() {
        let _ = window.destroy();
    }
    result
}

#[cfg(windows)]
fn attach_webview2_policy(
    content: &tauri::Webview,
    landing: tauri::Url,
    shield: Arc<AtomicBool>,
) -> tauri::Result<()> {
    use std::{cell::RefCell, rc::Rc};
    use webview2_com::{
        LaunchingExternalUriSchemeEventHandler,
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT,
            COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL, ICoreWebView2_2, ICoreWebView2_18,
            ICoreWebView2_22,
        },
        NavigationStartingEventHandler, WebResourceRequestedEventHandler, take_pwstr,
    };
    use windows::{
        Win32::System::Com::IStream,
        core::{BOOL, Interface, PCWSTR, PWSTR, w},
    };

    let owner = content.window();
    content.with_webview(move |view| {
        let register = || unsafe {
            let webview = view.controller().CoreWebView2()?;
            let environment = webview.cast::<ICoreWebView2_2>()?.Environment()?;
            let previous = Rc::new(RefCell::new(None::<String>));
            let last_request = previous.clone();
            let navigation_shield = shield.clone();
            let navigation = NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut address = PWSTR::null();
                let mut redirected = BOOL::default();
                args.IsRedirected(&mut redirected)?;
                args.Uri(&mut address)?;
                let address = take_pwstr(address);
                if address == "about:blank" {
                    return Ok(());
                }
                if allowed(
                    &address,
                    last_request.borrow().as_deref(),
                    redirected.as_bool(),
                    navigation_shield.load(Ordering::Relaxed),
                ) {
                    last_request.replace(Some(address));
                } else {
                    args.SetCancel(true)?;
                }
                Ok(())
            }));
            let resources = WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                if !shield.load(Ordering::Relaxed) {
                    return Ok(());
                }
                let mut address = PWSTR::null();
                let mut context = COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL;
                args.Request()?.Uri(&mut address)?;
                let address = take_pwstr(address);
                args.ResourceContext(&mut context)?;
                let main_frame = context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT
                    && previous.borrow().as_deref() == Some(address.as_str());
                if BROWSER_FILTER.resource(&address, main_frame) {
                    let response = environment.CreateWebResourceResponse(
                        None::<&IStream>,
                        403,
                        w!("Blocked"),
                        PCWSTR::null(),
                    )?;
                    args.SetResponse(&response)?;
                }
                Ok(())
            }));
            webview.add_NavigationStarting(&navigation, &mut 0)?;
            if let Ok(runtime) = webview.cast::<ICoreWebView2_18>() {
                let external =
                    LaunchingExternalUriSchemeEventHandler::create(Box::new(|_, args| {
                        if let Some(args) = args {
                            args.SetCancel(true)?;
                        }
                        Ok(())
                    }));
                runtime.add_LaunchingExternalUriScheme(&external, &mut 0)?;
            }
            if let Ok(runtime) = webview.cast::<ICoreWebView2_22>() {
                runtime.AddWebResourceRequestedFilterWithRequestSourceKinds(
                    w!("http*://*"),
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                )?;
            } else {
                webview.AddWebResourceRequestedFilter(
                    w!("http*://*"),
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                )?;
            }
            webview.add_WebResourceRequested(&resources, &mut 0)?;
            let address = webview2_com::CoTaskMemPWSTR::from(landing.as_str());
            webview.Navigate(*address.as_ref().as_pcwstr())
        };
        if let Err(error) = register() {
            eprintln!("Could not initialize browser navigation policy: {error}");
            let _ = owner.destroy();
        }
    })
}

#[derive(serde::Serialize)]
pub struct BrowserStatus {
    address: String,
    back: bool,
    forward: bool,
    shield: bool,
}

// Only the packaged toolbar may ask the player that launched it for profile actions.
// No API headers or library credentials cross into the third-party WebView2 surface.
#[cfg(windows)]
async fn bookmarks(app: &AppHandle, input: &str) -> Result<serde_json::Value, String> {
    use super::combined::evaluate;
    use serde_json::{Value, json};
    let request: Value = serde_json::from_str(input).map_err(|_| "Invalid bookmark request")?;
    let owner = app
        .state::<Browser>()
        .owner
        .lock()
        .unwrap()
        .clone()
        .ok_or("Open a library first")?;
    let player = app
        .get_webview_window(&owner)
        .ok_or("Open a signed-in library first")?;
    let origin = player
        .url()
        .map_err(|_| "Library closed")?
        .origin()
        .ascii_serialization();
    let key = json!(format!("nf_{}", uuid::Uuid::new_v4().simple()));
    let script = format!(
        r#"(() => {{
        if (location.origin !== {}) return false;
        const key = {key};
        const timer = setTimeout(() => delete window[key], 15000);
        {}({request}).then(value => {{ window[key] = value; }});
        return true;
    }})()"#,
        json!(origin),
        include_str!("../../desktop/profile-bookmarks.js")
    );
    if evaluate(&player, script).await? != true {
        return Err("Library changed".into());
    }
    for _ in 0..80 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if app.state::<Browser>().owner.lock().unwrap().as_ref() != Some(&owner) {
            return Err("Library changed".into());
        }
        let value = evaluate(&player, format!("(() => {{ const data=window[{key}]; if (data) delete window[{key}]; return data || null; }})()")).await?;
        if !value.is_null() {
            return Ok(value);
        }
    }
    Err("The library did not respond".into())
}

#[tauri::command]
pub async fn browser_control(
    webview: tauri::Webview,
    command: String,
    value: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(windows)]
    {
        use webview2_com::{CoTaskMemPWSTR, take_pwstr};
        use windows::core::{BOOL, PWSTR};

        if webview.label() != CHROME
            || webview.window().label() != LABEL
            || !webview
                .url()
                .is_ok_and(|url| super::local_document(&url, "/browser.html"))
        {
            return Err("Open the Nerdflix browser toolbar.".into());
        }
        let app = webview.app_handle();
        if command == "bookmarks" {
            return bookmarks(app, value.as_deref().unwrap_or("")).await;
        }
        let shield = app.state::<Browser>().shield.clone();
        let content = app.get_webview(CONTENT).ok_or("Browser unavailable.")?;
        let destination = if command == "navigate" {
            Some(
                value
                    .as_deref()
                    .and_then(nerdflix_library_core::preferences::browser_address)
                    .filter(|url| {
                        allowed(url.as_str(), None, false, shield.load(Ordering::Relaxed))
                    })
                    .ok_or("Invalid or blocked address.")?,
            )
        } else {
            None
        };
        let (send, receive) = tokio::sync::oneshot::channel();
        content
            .with_webview(move |view| {
                let query = || unsafe {
                    let core = view.controller().CoreWebView2()?;
                    let (mut back, mut forward) = (BOOL::default(), BOOL::default());
                    core.CanGoBack(&mut back)?;
                    core.CanGoForward(&mut forward)?;
                    match command.as_str() {
                        "navigate" => {
                            if let Some(url) = destination {
                                let target = CoTaskMemPWSTR::from(url.as_str());
                                core.Navigate(*target.as_ref().as_pcwstr())?;
                            }
                        }
                        "back" if back.as_bool() => core.GoBack()?,
                        "forward" if forward.as_bool() => core.GoForward()?,
                        "reload" => core.Reload()?,
                        "shield" => {
                            shield.fetch_xor(true, Ordering::Relaxed);
                            core.Reload()?;
                        }
                        _ => {}
                    }
                    let mut uri = PWSTR::null();
                    core.Source(&mut uri)?;
                    Ok::<_, windows::core::Error>(BrowserStatus {
                        address: take_pwstr(uri),
                        back: back.as_bool(),
                        forward: forward.as_bool(),
                        shield: shield.load(Ordering::Relaxed),
                    })
                };
                let _ = send.send(query().map_err(|_| "Browser unavailable.".to_owned()));
            })
            .map_err(|_| "Browser unavailable.")?;
        let status = receive.await.map_err(|_| "Browser unavailable.")??;
        return Ok(serde_json::json!(status));
    }
    #[cfg(not(windows))]
    {
        let _ = (webview, command, value);
        Err("Browser toolbar unavailable on this platform.".into())
    }
}

pub const DEVICE_LAUNCHER: &str = r#"
if (window === window.top) {
    window.NerdflixDeviceLauncher = Object.freeze({
        open() { if (navigator.userActivation.isActive) location.href = "nerdflix-device://open"; }
    });
}
"#;

pub const BROWSER_LAUNCHER: &str = r#"
if (window === window.top) {
    window.NerdflixBrowser = Object.freeze({
        open(url) {
            if (navigator.userActivation.isActive) location.href = "nerdflix-browser://open?url=" + encodeURIComponent(url);
        }
    });
}
"#;

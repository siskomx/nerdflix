use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use tauri::{
    AppHandle, Manager, WebviewUrl,
    webview::{DownloadEvent, NewWindowResponse, PermissionKind, PermissionResponse},
};

const LABEL: &str = "isolated-browser";

#[derive(Default)]
pub struct Browser {
    open: tokio::sync::Mutex<()>,
    shield: Arc<AtomicBool>,
}

fn allowed(url: &str, page: Option<&str>, redirect: bool, shield: bool) -> bool {
    let input = serde_json::json!({"version":1,"generation":1,"op":"browser_navigation","url":url,"page":page,"redirect":redirect,"shield":shield});
    let decision = nerdflix_library_core::dispatch_json(&input.to_string());
    serde_json::from_str::<serde_json::Value>(&decision)
        .is_ok_and(|response| response["result"]["allowed"] == true)
}

pub fn open(app: &AppHandle, raw: &str) {
    let Some(url) = nerdflix_library_core::preferences::browser_address(raw) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let browser = app.state::<Browser>();
        let _guard = browser.open.lock().await;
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
    use std::cell::RefCell;
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, ICoreWebView2_2},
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
            let previous = RefCell::new(None::<String>);
            let navigation_shield = shield.clone();
            let navigation = NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut address = PWSTR::null();
                let mut redirected = BOOL::default();
                args.IsRedirected(&mut redirected)?;
                args.Uri(&mut address)?;
                let address = take_pwstr(address);
                if address != "about:blank"
                    && !allowed(
                        &address,
                        previous.borrow().as_deref(),
                        redirected.as_bool(),
                        navigation_shield.load(Ordering::Relaxed),
                    )
                {
                    args.SetCancel(true)?;
                } else {
                    previous.replace(Some(address));
                }
                Ok(())
            }));
            let resources = WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut address = PWSTR::null();
                args.Request()?.Uri(&mut address)?;
                let address = take_pwstr(address);
                if shield.load(Ordering::Relaxed) && !allowed(&address, None, false, true) {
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
            webview.AddWebResourceRequestedFilter(
                w!("http*://*"),
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
            )?;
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

#[tauri::command]
pub async fn browser_control(
    webview: tauri::Webview,
    command: String,
    value: Option<String>,
) -> Result<BrowserStatus, String> {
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
        return receive.await.map_err(|_| "Browser unavailable.")?;
    }
    #[cfg(not(windows))]
    {
        let _ = (webview, command, value);
        Err("Browser toolbar unavailable on this platform.".into())
    }
}

pub const PLAYER_LAUNCHERS: &str = r#"
if (window === window.top) {
    window.NerdflixDeviceLauncher = Object.freeze({
        open() { if (navigator.userActivation.isActive) location.href = "nerdflix-device://open"; }
    });
    window.NerdflixBrowser = Object.freeze({
        open(url) {
            if (navigator.userActivation.isActive) location.href = "nerdflix-browser://open?url=" + encodeURIComponent(url);
        }
    });
}
"#;

use tauri::{
    AppHandle, Manager,
    webview::{DownloadEvent, NewWindowResponse, PermissionKind, PermissionResponse},
    WebviewUrl, WebviewWindowBuilder,
};

const LABEL: &str = "isolated-browser";

fn permitted(url: &tauri::Url) -> bool {
    allowed(url.as_str(), None, false)
}

fn allowed(url: &str, page: Option<&str>, redirect: bool) -> bool {
    let input = serde_json::json!({"version":1,"generation":1,"op":"browser_navigation","url":url,"page":page,"redirect":redirect,"shield":true});
    let decision = nerdflix_library_core::dispatch_json(&input.to_string());
    serde_json::from_str::<serde_json::Value>(&decision)
        .is_ok_and(|response| response["result"]["allowed"] == true)
}

pub fn open(app: &AppHandle, raw: &str) {
    let Some(url) = nerdflix_library_core::preferences::browser_address(raw).filter(permitted) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(existing) = app.get_webview_window(LABEL) {
            let _ = existing.navigate(url);
            super::activate(&app, LABEL);
            return;
        }
        let data = app.state::<super::Connection>().web_data.join("isolated-browser");
        if std::fs::create_dir_all(&data).is_err() { return; }
        let blank = tauri::Url::parse("about:blank").expect("static browser address");
        match WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(blank))
            .title("Nerdflix Browser")
            .data_directory(data)
            .inner_size(1100.0, 760.0)
            .on_navigation(|url| url.as_str() == "about:blank" || permitted(url))
            .on_permission_request(|_, kind| match kind {
                PermissionKind::Camera | PermissionKind::Microphone => PermissionResponse::Deny,
                _ => PermissionResponse::Default,
            })
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_download(|_, event| match event {
                DownloadEvent::Requested { url, .. } => permitted(&url),
                _ => true,
            })
            .build()
        {
            Ok(window) => {
                #[cfg(windows)]
                attach_webview2_policy(&window, url);
                #[cfg(not(windows))]
                let _ = window.navigate(url);
            }
            Err(error) => eprintln!("Could not open the isolated browser: {error}"),
        }
    });
}

#[cfg(windows)]
fn attach_webview2_policy(window: &tauri::WebviewWindow, landing: tauri::Url) {
    use std::cell::RefCell;
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, ICoreWebView2_2},
        NavigationStartingEventHandler, WebResourceRequestedEventHandler, take_pwstr,
    };
    use windows::{
        Win32::System::Com::IStream,
        core::{BOOL, Interface, PCWSTR, PWSTR, w},
    };

    let _ = window.with_webview(move |view| {
        let register = || unsafe {
            let webview = view.controller().CoreWebView2()?;
            let environment = webview.cast::<ICoreWebView2_2>()?.Environment()?;
            let previous = RefCell::new(None::<String>);
            let navigation = NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut address = PWSTR::null();
                let mut redirected = BOOL::default();
                args.IsRedirected(&mut redirected)?;
                args.Uri(&mut address)?;
                let address = take_pwstr(address);
                if address != "about:blank" && !allowed(&address, previous.borrow().as_deref(), redirected.as_bool()) {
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
                if (address.starts_with("https://") || address.starts_with("http://")) && !allowed(&address, None, false) {
                    let response = environment.CreateWebResourceResponse(None::<&IStream>, 403, w!("Blocked"), PCWSTR::null())?;
                    args.SetResponse(&response)?;
                }
                Ok(())
            }));
            webview.add_NavigationStarting(&navigation, &mut 0)?;
            webview.AddWebResourceRequestedFilter(w!("http*://*"), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)?;
            webview.add_WebResourceRequested(&resources, &mut 0)?;
            let address = webview2_com::CoTaskMemPWSTR::from(landing.as_str());
            webview.Navigate(*address.as_ref().as_pcwstr())
        };
        if let Err(error) = register() {
            eprintln!("Could not initialize browser navigation policy: {error}");
        }
    });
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

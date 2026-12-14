use tauri::{AppHandle, Manager, WebviewWindow};
use webview2_com::{
    Microsoft::Web::WebView2::Win32::COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED,
    NavigationCompletedEventHandler,
};
use windows::core::BOOL;

use crate::Connection;

pub fn watch_navigation(window: &WebviewWindow, app: AppHandle, origin: String) {
    let Ok(hwnd) = window.hwnd() else { return };
    let hwnd = hwnd.0 as usize;
    let label = window.label().to_owned();
    let _ = window.with_webview(move |view| {
        let handler = NavigationCompletedEventHandler::create(Box::new(move |_, event| {
            let Some(event) = event else { return Ok(()) };
            let mut success = BOOL::default();
            let mut status = Default::default();
            unsafe {
                event.IsSuccess(&mut success)?;
                event.WebErrorStatus(&mut status)?;
            }
            if !success.as_bool() && status != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED {
                let app = app.clone();
                let origin = origin.clone();
                tauri::async_runtime::spawn(recover_player(app, label.clone(), hwnd, origin));
            }
            Ok(())
        }));
        let subscribe = || unsafe {
            view.controller()
                .CoreWebView2()?
                .add_NavigationCompleted(&handler, &mut 0)
        };
        if let Err(error) = subscribe() {
            eprintln!("Could not observe WebView2 network errors: {error}");
        }
    });
}

async fn recover_player(app: AppHandle, label: String, hwnd: usize, origin: String) {
    let connection = app.state::<Connection>();
    // WebView2 also reports HTTP errors and aborted loads. Confirm the server is down.
    if connection.reachable(&origin).await {
        return;
    }
    let _guard = connection.guard.lock().await;
    let (Some(player), Some(setup)) = (
        app.get_webview_window(&label),
        app.get_webview_window("setup"),
    ) else {
        return;
    };
    let current = player.hwnd().is_ok_and(|handle| handle.0 as usize == hwnd);
    if current && player.is_visible().unwrap_or(false) && !setup.is_visible().unwrap_or(false) {
        // Reload the bundled setup so it starts its normal retry flow using the saved addresses.
        let _ = setup.show();
        let _ = setup.set_focus();
        let _ = player.hide();
        let _ = setup.eval("location.reload()");
    }
}

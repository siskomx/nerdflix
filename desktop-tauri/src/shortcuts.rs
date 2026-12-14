use tauri::{AppHandle, WebviewWindow};
use webview2_com::{
    AcceleratorKeyPressedEventHandler,
    Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, COREWEBVIEW2_PHYSICAL_KEY_STATUS,
    },
};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_U};

pub fn register(window: &WebviewWindow, app: AppHandle) {
    let _ = window.with_webview(move |view| {
        let handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, event| {
            let Some(event) = event else { return Ok(()) };
            let (mut kind, mut key) = (Default::default(), 0);
            let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
            unsafe {
                event.KeyEventKind(&mut kind)?;
                event.VirtualKey(&mut key)?;
                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                    || key != u32::from(VK_U.0)
                    || GetKeyState(i32::from(VK_CONTROL.0)) >= 0
                {
                    return Ok(());
                }
                event.PhysicalKeyStatus(&mut status)?;
                event.SetHandled(true)?;
            }
            if !status.WasKeyDown.as_bool() {
                // WebView2 callbacks are synchronous. Queue UI work after handling the key.
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        super::show_local(&handle, "upload", "Add to library");
                    });
                });
            }
            Ok(())
        }));
        if let Err(error) = unsafe {
            view.controller()
                .add_AcceleratorKeyPressed(&handler, &mut 0)
        } {
            eprintln!("Could not register the WebView2 upload shortcut: {error}");
        }
    });
}

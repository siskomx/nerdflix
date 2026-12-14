use std::{
    cell::RefCell,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
};

use tauri::WebviewWindow;
use webview2_com::{
    IsDocumentPlayingAudioChangedEventHandler, Microsoft::Web::WebView2::Win32::ICoreWebView2_8,
};
use windows::{
    Win32::{
        Foundation::HANDLE,
        System::{
            Power::{
                PowerClearRequest, PowerCreateRequest, PowerRequestSystemRequired, PowerSetRequest,
            },
            Threading::{POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0},
        },
    },
    core::{BOOL, Interface, PWSTR, Result},
};

pub struct SystemRequest(OwnedHandle);

impl SystemRequest {
    pub fn acquire(reason: &str) -> Result<Self> {
        let mut reason: Vec<u16> = reason.encode_utf16().chain([0]).collect();
        let context = REASON_CONTEXT {
            Version: 0,
            Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 {
                SimpleReasonString: PWSTR(reason.as_mut_ptr()),
            },
        };
        // Windows copies the reason during creation. Own the resulting handle even if setting the request fails.
        unsafe {
            let handle = PowerCreateRequest(&context)?;
            let owned = OwnedHandle::from_raw_handle(handle.0);
            PowerSetRequest(handle, PowerRequestSystemRequired)?;
            Ok(Self(owned))
        }
    }
}

impl Drop for SystemRequest {
    fn drop(&mut self) {
        // Clear the one request before OwnedHandle closes the handle.
        let _ = unsafe {
            PowerClearRequest(HANDLE(self.0.as_raw_handle()), PowerRequestSystemRequired)
        };
    }
}

pub fn watch_playback(window: &WebviewWindow) {
    let _ = window.with_webview(|view| {
        // WebView2 owns the subscription and drops its request state when the player is destroyed.
        // Use the event sender instead of capturing the browser interface in its own handler.
        let active = RefCell::new(None);
        let handler =
            IsDocumentPlayingAudioChangedEventHandler::create(Box::new(move |sender, _| {
                let Some(sender) = sender else { return Ok(()) };
                let core = sender.cast::<ICoreWebView2_8>()?;
                let mut playing = BOOL::default();
                unsafe { core.IsDocumentPlayingAudio(&mut playing)? };
                let mut request = active.borrow_mut();
                if playing.as_bool() {
                    if request.is_none() {
                        *request = SystemRequest::acquire("Nerdflix playback").ok();
                    }
                } else {
                    request.take();
                }
                Ok(())
            }));
        let install = || -> Result<()> {
            let core = unsafe { view.controller().CoreWebView2()? }.cast::<ICoreWebView2_8>()?;
            unsafe { core.add_IsDocumentPlayingAudioChanged(&handler, &mut 0) }
        };
        if let Err(error) = install() {
            eprintln!("Could not observe WebView2 playback: {error}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acquires_and_releases_a_system_request() {
        let request = SystemRequest::acquire("Nerdflix Windows wake test").unwrap();
        drop(request);
    }
}

use std::{fs::File, io::Read, slice};

use nerdflix_library_core::browser_filter::{BROWSER_FILTER, MAX_HOST_LIST_BYTES};

unsafe fn text(pointer: *const u16, length: u32, limit: u32) -> Option<String> {
    if pointer.is_null() || length > limit {
        return None;
    }
    // SAFETY: The Windows caller keeps a UTF-16 buffer alive for this call.
    String::from_utf16(unsafe { slice::from_raw_parts(pointer, length as usize) }).ok()
}

/// # Safety
/// `path` must be readable for `length` UTF-16 code units.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn nf_browser_load_hosts(path: *const u16, length: u32) -> u32 {
    let Some(path) = (unsafe { text(path, length, 32_767) }) else {
        return 0;
    };
    let Ok(file) = File::open(path) else { return 0 };
    let mut hosts = String::new();
    if file
        .take(MAX_HOST_LIST_BYTES as u64 + 1)
        .read_to_string(&mut hosts)
        .is_err()
    {
        return 0;
    }
    BROWSER_FILTER.replace_hosts(&hosts) as u32
}

/// # Safety
/// `url` and any nonnull `page` must be readable for their specified UTF-16 lengths.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn nf_browser_navigation(
    url: *const u16,
    length: u32,
    page: *const u16,
    page_length: u32,
    shield: i32,
    redirect: i32,
) -> i32 {
    let Some(url) = (unsafe { text(url, length, 2_000) }) else {
        return 0;
    };
    let page = unsafe { text(page, page_length, 2_000) };
    i32::from(
        BROWSER_FILTER
            .navigation(&url, page.as_deref(), shield != 0, redirect != 0)
            .is_ok(),
    )
}

/// # Safety
/// `url` must be readable for `length` UTF-16 code units.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn nf_browser_resource(url: *const u16, length: u32, main_frame: i32) -> i32 {
    i32::from(
        unsafe { text(url, length, 64 * 1024) }
            .is_some_and(|url| BROWSER_FILTER.resource(&url, main_frame != 0)),
    )
}

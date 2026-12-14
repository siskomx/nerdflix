use jni::{
    objects::{JClass, JString},
    sys::jstring,
    JNIEnv,
};

#[no_mangle]
pub extern "system" fn Java_com_nerdflix_host_LibraryNative_batch(
    mut env: JNIEnv,
    _: JClass,
    input: JString,
) -> jstring {
    let input = env.get_string(&input).ok().map(String::from);
    let output = input.map(|input| {
        std::panic::catch_unwind(|| nerdflix_library_core::dispatch_json(&input))
            .unwrap_or_else(|_| r#"{"error":"native_failure"}"#.into())
    });
    env.new_string(output.as_deref().unwrap_or(r#"{"error":"invalid_input"}"#))
        .map_or(std::ptr::null_mut(), JString::into_raw)
}

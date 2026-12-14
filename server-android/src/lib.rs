use std::{path::{Path, PathBuf}, panic::{AssertUnwindSafe, catch_unwind}, sync::{Mutex, OnceLock}};

use jni::{JNIEnv, JavaVM, objects::{GlobalRef, JClass, JLongArray, JObject, JString, JValue}, sys::jstring};
use nerdflix_server::{DocumentVideo, ReadRegion, ServerConfig, ServerHandle, StorageItem, StorageProvider};
use std::{io, os::fd::FromRawFd, sync::Arc};
use serde_json::{Value, json};

struct AndroidDocuments {
    java: JavaVM,
    callbacks: GlobalRef,
}

impl AndroidDocuments {
    fn call<T>(&self, f: impl FnOnce(&mut JNIEnv) -> jni::errors::Result<T>) -> io::Result<T> {
        let mut env = self.java.attach_current_thread().map_err(|_| io::ErrorKind::NotConnected)?;
        let result = f(&mut env);
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        result.map_err(|_| io::ErrorKind::InvalidData.into())
    }

    fn region(&self, method: &str, source: &str, key: &str, ticket: Option<&str>) -> io::Result<ReadRegion> {
        let values = self.call(|env| {
            let source = JObject::from(env.new_string(source)?);
            let key = JObject::from(env.new_string(key)?);
            let result = if let Some(ticket) = ticket {
                let ticket = JObject::from(env.new_string(ticket)?);
                env.call_method(self.callbacks.as_obj(), method,
                    "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)[J",
                    &[JValue::Object(&source), JValue::Object(&key), JValue::Object(&ticket)])?
            } else {
                env.call_method(self.callbacks.as_obj(), method,
                    "(Ljava/lang/String;Ljava/lang/String;)[J", &[JValue::Object(&source), JValue::Object(&key)])?
            }.l()?;
            let array = JLongArray::from(result);
            let mut values = [0; 3];
            env.get_long_array_region(&array, 0, &mut values)?;
            Ok(values)
        })?;
        let fd = i32::try_from(values[0]).ok().filter(|fd| *fd >= 0).ok_or(io::ErrorKind::InvalidData)?;
        // ParcelFileDescriptor.detachFd transfers exclusive ownership to Rust.
        let file = unsafe { std::fs::File::from_raw_fd(fd) };
        let offset = u64::try_from(values[1]).map_err(|_| io::ErrorKind::InvalidData)?;
        let length = u64::try_from(values[2]).map_err(|_| io::ErrorKind::InvalidData)?;
        Ok(ReadRegion { file, offset, length })
    }
}

impl StorageProvider for AndroidDocuments {
    fn list(&self, source: &str) -> io::Result<Vec<StorageItem>> {
        let data: String = self.call(|env| {
            let source = JObject::from(env.new_string(source)?);
            let result = env.call_method(self.callbacks.as_obj(), "inventory",
                "(Ljava/lang/String;)Ljava/lang/String;", &[JValue::Object(&source)])?.l()?;
            let result = JString::from(result);
            Ok(env.get_string(&result)?.into())
        })?;
        serde_json::from_str(&data).map_err(|_| io::ErrorKind::InvalidData.into())
    }

    fn open(&self, source: &str, key: &str) -> io::Result<ReadRegion> {
        self.region("openRegion", source, key, None)
    }

    fn inspect_video(&self, source: &str, key: &str) -> io::Result<Option<DocumentVideo>> {
        let value: Option<String> = self.call(|env| {
            let source = JObject::from(env.new_string(source)?);
            let key = JObject::from(env.new_string(key)?);
            let result = env.call_method(self.callbacks.as_obj(), "inspectVideo",
                "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&source), JValue::Object(&key)])?.l()?;
            if result.is_null() {
                return Ok(None);
            }
            let result = JString::from(result);
            Ok(Some(env.get_string(&result)?.into()))
        })?;
        value.map(|json| serde_json::from_str(&json).map_err(|_| io::ErrorKind::InvalidData.into())).transpose()
    }

    fn prepare_mp4(&self, source: &str, key: &str, max_height: Option<i64>, encode: bool) -> io::Result<Option<String>> {
        let height = max_height.map(|height| height.clamp(1, i32::MAX.into()) as i32).unwrap_or(0);
        self.call(|env| {
            let source = JObject::from(env.new_string(source)?);
            let key = JObject::from(env.new_string(key)?);
            let result = env.call_method(self.callbacks.as_obj(), "prepareMp4",
                "(Ljava/lang/String;Ljava/lang/String;IZ)Ljava/lang/String;",
                &[JValue::Object(&source), JValue::Object(&key), JValue::Int(height), JValue::Bool(u8::from(encode))])?.l()?;
            if result.is_null() {
                return Ok(None);
            }
            let result = JString::from(result);
            Ok(Some(env.get_string(&result)?.into()))
        })
    }

    fn open_mp4(&self, source: &str, key: &str, ticket: &str) -> io::Result<ReadRegion> {
        self.region("openMp4", source, key, Some(ticket))
    }
}

struct Host {
    runtime: tokio::runtime::Runtime,
    running: Option<ServerHandle>,
}

static HOST: OnceLock<Mutex<Host>> = OnceLock::new();

fn with_host(action: impl FnOnce(&mut Host) -> Result<Value, String>) -> Result<Value, String> {
    if HOST.get().is_none() {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2)
            .enable_all().build().map_err(|_| "Could not start the host runtime")?;
        let _ = HOST.set(Mutex::new(Host { runtime, running: None }));
    }
    let mut host = HOST.get().unwrap().lock().map_err(|_| "The host needs an app restart")?;
    action(&mut host)
}

fn response(mut env: JNIEnv, call: impl FnOnce(&mut JNIEnv) -> Result<Value, String>) -> jstring {
    let value = match catch_unwind(AssertUnwindSafe(|| call(&mut env))) {
        Ok(Ok(result)) => result,
        Ok(Err(error)) => json!({ "state": "Failed", "error": error }),
        Err(_) => json!({ "state": "Failed", "error": "The native host stopped unexpectedly" }),
    };
    env.new_string(value.to_string()).map_or(std::ptr::null_mut(), JString::into_raw)
}

fn string(env: &mut JNIEnv, value: &JString) -> Result<String, String> {
    env.get_string(value).map(Into::into).map_err(|_| "Invalid native host argument".into())
}

fn status(host: &Host) -> Value {
    match host.running.as_ref().map(ServerHandle::status) {
        Some(status) if status.running => json!({ "state": match &status.lan {
            Some(lan) if lan.advertised => "LAN", Some(_) => "Degraded", None => "Local"
        }, "server": status }),
        Some(_) => json!({ "state": "Failed", "error": "The listener stopped unexpectedly" }),
        None => json!({ "state": "Stopped" }),
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_nerdflix_host_NativeHost_start(
    env: JNIEnv, _: JClass, data: JString, web: JString, media: JString, admin: JString, device: JString,
    recordings: JString, callbacks: JObject,
) -> jstring {
    response(env, |env| {
        let (data, web, media) = (string(env, &data)?, string(env, &web)?, string(env, &media)?);
        let (admin, device) = (string(env, &admin)?, string(env, &device)?);
        let recordings = string(env, &recordings)?;
        if admin.is_empty() || device.is_empty() || admin == device {
            return Err("The private host credentials are unavailable".into());
        }
        let storage = AndroidDocuments {
            java: env.get_java_vm().map_err(|_| "Android VM unavailable")?,
            callbacks: env.new_global_ref(callbacks).map_err(|_| "Document provider unavailable")?,
        };
        with_host(|host| {
            if host.running.as_ref().is_some_and(|running| running.status().running) {
                return Ok(status(host));
            }
            host.running.take();
            let mut config = ServerConfig::local(PathBuf::from(data), PathBuf::from(web), Path::new(&media));
            config.admin_token = Some(admin);
            config.local_device_token = Some(device);
            config.storage = Some(Arc::new(storage));
            config.recording_dir = (!recordings.is_empty()).then(|| PathBuf::from(recordings));
            let running = host.runtime.block_on(nerdflix_server::start(config))
                .map_err(|_| "Could not open the private database or start the loopback listener. Check storage and retry.")?;
            host.running = Some(running);
            Ok(status(host))
        })
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_nerdflix_host_NativeHost_status(env: JNIEnv, _: JClass) -> jstring {
    response(env, |_| {
        if HOST.get().is_none() { return Ok(json!({ "state": "Stopped" })); }
        with_host(|host| Ok(status(host)))
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_nerdflix_host_NativeHost_stop(env: JNIEnv, _: JClass) -> jstring {
    response(env, |_| {
        if HOST.get().is_none() { return Ok(json!({ "state": "Stopped" })); }
        with_host(|host| {
            if let Some(running) = host.running.take() {
                host.runtime.block_on(running.stop()).map_err(|_| "Host shutdown did not complete cleanly")?;
            }
            Ok(status(host))
        })
    })
}


#[unsafe(no_mangle)]
pub extern "system" fn Java_com_nerdflix_host_NativeHost_documentSources(env: JNIEnv, _: JClass) -> jstring {
    response(env, |_| {
        with_host(|host| {
            let running = host.running.as_ref().ok_or("Start hosting before refreshing libraries")?;
            let sources = host.runtime.block_on(running.document_sources())
                .map_err(|_| "Saved document libraries could not be read")?;
            Ok(json!({ "sources": sources }))
        })
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_nerdflix_host_NativeHost_scanDocuments(
    env: JNIEnv, _: JClass, source: JString, name: JString,
) -> jstring {
    response(env, |env| {
        let (source, name) = (string(env, &source)?, string(env, &name)?);
        with_host(|host| {
            let running = host.running.as_ref().ok_or("Start hosting before adding a library")?;
            let count = host.runtime.block_on(running.refresh_documents(source, name))
                .map_err(|_| "The document source is offline or its read grant is unavailable")?;
            Ok(json!({ "state": "Local", "files": count }))
        })
    })
}


#[unsafe(no_mangle)]
pub extern "system" fn Java_com_nerdflix_host_NativeHost_addWebDav(
    env: JNIEnv, _: JClass, address: JString, username: JString, password: JString,
) -> jstring {
    response(env, |env| {
        let address = string(env, &address)?;
        let username = string(env, &username)?;
        let password = string(env, &password)?;
        with_host(|host| {
            let running = host.running.as_ref().ok_or("Start hosting before adding a library")?;
            let count = host.runtime.block_on(running.add_webdav(&address, username, password))
                .map_err(|_| "Check the private WebDAV address, credentials and media folder.")?;
            Ok(json!({ "files": count }))
        })
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_nerdflix_host_NativeHost_setLan(
    env: JNIEnv, _: JClass, address: JString, port: i32, name: JString,
) -> jstring {
    response(env, |env| {
        let (address, name) = (string(env, &address)?, string(env, &name)?);
        with_host(|host| {
            let running = host.running.as_mut().ok_or("Start hosting first")?;
            if address.is_empty() {
                host.runtime.block_on(running.disable_lan()).map_err(|_| "Could not disable LAN sharing")?;
            } else {
                let address = address.parse().map_err(|_| "Choose a private IPv4 address")?;
                let port = u16::try_from(port).map_err(|_| "Choose a port from 0 to 65535")?;
                host.runtime.block_on(running.enable_lan(address, port, &name))
                    .map_err(|_| "LAN sharing was not enabled. Check the address or try another port.")?;
            }
            Ok(status(host))
        })
    })
}

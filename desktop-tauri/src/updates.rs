use std::time::Duration;

use serde::Deserialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

use crate::Connection;

#[derive(Deserialize)]
struct Manifest {
    version: String,
    sha256: String,
}

/// True when `candidate` is a higher dotted version than `current`.
fn newer(candidate: &str, current: &str) -> bool {
    let parts = |v: &str| {
        let mut n = v
            .split('.')
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect::<Vec<_>>();
        n.resize(3, 0);
        n
    };
    parts(candidate) > parts(current)
}

/// The installer runs as the user, so it is only fetched over https or from this machine.
fn safe_origin(origin: &str) -> bool {
    origin.starts_with("https://")
        || origin.starts_with("http://127.0.0.1")
        || origin.starts_with("http://localhost")
}

/// Menu action: report the outcome either way.
pub fn check(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move { run(&app, true).await });
}

/// Startup check: only speaks up when a newer installer is published.
pub fn check_quietly(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(20)).await;
        run(&app, false).await;
    });
}

async fn run(app: &AppHandle, announce: bool) {
    let say = |message: String| {
        if announce {
            app.dialog().message(message).title("Nerdflix").show(|_| {});
        }
    };
    let connection = app.state::<Connection>();
    let origins: Vec<String> = match connection.registry().await {
        Ok(registry) => registry
            .libraries()
            .iter()
            .map(|l| l.origin.clone())
            .collect(),
        Err(_) => Vec::new(),
    };
    let current = app.package_info().version.to_string();
    let mut best: Option<(String, Manifest)> = None;
    let mut answered = false;
    for origin in origins {
        let Ok(response) = connection
            .client
            .get(format!("{origin}/api/app/desktop"))
            .timeout(Duration::from_secs(6))
            .send()
            .await
        else {
            continue;
        };
        let Ok(manifest) = response.json::<Manifest>().await else {
            continue;
        };
        answered = true;
        if newer(&manifest.version, &current)
            && best
                .as_ref()
                .is_none_or(|(_, b)| newer(&manifest.version, &b.version))
        {
            best = Some((origin, manifest));
        }
    }
    let Some((origin, manifest)) = best else {
        say(if answered {
            format!("Nerdflix {current} is the newest version that your servers offer.")
        } else {
            "None of your servers answered with update information. Check the connection and try again.".into()
        });
        return;
    };
    if !safe_origin(&origin) {
        say(format!(
            "Nerdflix {} is available, but updates only download over https. Connect with the https address of your server.",
            manifest.version
        ));
        return;
    }
    let (yes, answer) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(format!(
            "Nerdflix {} is available (you have {current}). Install it now? Nerdflix will close.",
            manifest.version
        ))
        .title("Nerdflix update")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Install".into(),
            "Later".into(),
        ))
        .show(move |ok| {
            let _ = yes.send(ok);
        });
    if !answer.await.unwrap_or(false) {
        return;
    }
    match download(&connection, &origin, &manifest).await {
        Ok(path) => {
            if std::process::Command::new(&path).spawn().is_ok() {
                app.exit(0);
            } else {
                say("Could not start the installer.".into());
            }
        }
        Err(error) => app
            .dialog()
            .message(format!("The update failed: {error}"))
            .title("Nerdflix update")
            .show(|_| {}),
    }
}

async fn download(
    connection: &Connection,
    origin: &str,
    manifest: &Manifest,
) -> Result<std::path::PathBuf, String> {
    let bytes = connection
        .client
        .get(format!("{origin}/api/app/desktop.exe"))
        .timeout(Duration::from_secs(600))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.to_string())?
        .bytes()
        .await
        .map_err(|e| e.to_string())?;
    let digest = Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    if !digest.eq_ignore_ascii_case(manifest.sha256.trim()) {
        return Err("the installer did not match its checksum".into());
    }
    let path = std::env::temp_dir().join(format!("Nerdflix.Setup.{}.exe", manifest.version));
    tokio::fs::write(&path, &bytes)
        .await
        .map_err(|e| e.to_string())?;
    Ok(path)
}

#[cfg(test)]
mod version_tests {
    use super::{newer, safe_origin};

    #[test]
    fn compares_dotted_versions_numerically() {
        assert!(newer("0.2.10", "0.2.9"));
        assert!(newer("0.3.0", "0.2.99"));
        assert!(!newer("0.2.6", "0.2.6"));
        assert!(!newer("0.2.5", "0.2.6"));
    }

    #[test]
    fn only_downloads_over_https_or_loopback() {
        assert!(safe_origin("https://media.example.org"));
        assert!(safe_origin("http://127.0.0.1:8080"));
        assert!(!safe_origin("http://192.0.2.10:8080"));
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
        thread,
        time::{Duration, Instant},
    };
    use tauri_plugin_updater::{Error, UpdaterExt};

    const TIMEOUT: Duration = Duration::from_secs(5);

    fn serve_response(listener: &TcpListener, path: &str, status: &str, body: &[u8]) {
        let deadline = Instant::now() + TIMEOUT;
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "no request for {path}");
                    thread::sleep(Duration::from_millis(5));
                }
                Err(err) => panic!("accepting {path}: {err}"),
            }
        };
        stream.set_nonblocking(false).unwrap();
        stream.set_read_timeout(Some(TIMEOUT)).unwrap();
        stream.set_write_timeout(Some(TIMEOUT)).unwrap();
        let mut reader = BufReader::new(&mut stream);
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert_eq!(line.trim_end(), format!("GET {path} HTTP/1.1"));
        loop {
            line.clear();
            assert!(reader.read_line(&mut line).unwrap() > 0);
            if line == "\r\n" {
                break;
            }
        }
        write!(
            stream,
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .unwrap();
        stream.write_all(body).unwrap();
    }

    #[test]
    #[ignore = "run sign-fixture.ps1 to create disposable files and keys"]
    fn verifies_a_versioned_signature_without_installing() {
        let root = std::path::PathBuf::from(std::env::var_os("NERDFLIX_SIGN_FIXTURE").unwrap());
        let payload = std::fs::read(root.join("payload.bin")).unwrap();
        let pubkey = std::fs::read_to_string(root.join("fixture.key.pub")).unwrap();
        let signature = std::fs::read_to_string(root.join("payload.bin.sig")).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let manifest = |version: &str| {
            json!({
                "version": version,
                "url": format!("{base}/payload.bin"),
                "signature": signature.trim(),
            })
        };
        let valid = manifest("9.8.7");
        let mislabeled = manifest("9.8.8");
        let served_payload = payload.clone();
        let mut tampered_payload = payload.clone();
        tampered_payload[payload.len() / 2] ^= 1;
        let valid_body = valid.to_string();
        let mislabeled_body = mislabeled.to_string();
        let server = thread::spawn(move || {
            for (path, status, body) in [
                ("/versions.json", "200 OK", valid_body.as_bytes()),
                ("/payload.bin", "200 OK", served_payload.as_slice()),
                ("/payload.bin", "200 OK", tampered_payload.as_slice()),
                ("/versions.json", "200 OK", mislabeled_body.as_bytes()),
                ("/payload.bin", "200 OK", served_payload.as_slice()),
                ("/versions.json", "204 No Content", b""),
                ("/versions.json", "200 OK", b"not a JSON manifest"),
            ] {
                serve_response(&listener, path, status, body);
            }
        });
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().plugins.0.insert(
            "updater".into(),
            json!({
                "pubkey": pubkey.trim(),
                "requireSignedVersion": true,
                "dangerousInsecureTransportProtocol": true,
                "endpoints": [format!("{base}/versions.json")],
            }),
        );
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap();
        let updater = app
            .updater_builder()
            .no_proxy()
            .timeout(TIMEOUT)
            .build()
            .unwrap();

        let restored = updater.restore_update(valid).unwrap().unwrap();
        restored.verify(&payload).unwrap();
        assert!(matches!(
            updater
                .restore_update(mislabeled)
                .unwrap()
                .unwrap()
                .verify(&payload),
            Err(Error::SignedVersionMismatch { .. })
        ));

        tauri::async_runtime::block_on(async {
            let update = updater.check().await.unwrap().unwrap();
            assert_eq!(update.version, "9.8.7");
            assert_eq!(update.download(|_, _| {}, || {}).await.unwrap(), payload);
            assert!(matches!(
                update.download(|_, _| {}, || {}).await,
                Err(Error::Minisign(_))
            ));

            let update = updater.check().await.unwrap().unwrap();
            assert!(matches!(
                update.download(|_, _| {}, || {}).await,
                Err(Error::SignedVersionMismatch { .. })
            ));
            assert!(updater.check().await.unwrap().is_none());
            assert!(updater.check().await.is_err());
        });
        server.join().unwrap();
    }
}

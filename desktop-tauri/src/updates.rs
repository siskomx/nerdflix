use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::UpdaterExt;

pub fn check(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Only the preview's build-time channel can announce a preview update.
        let configured = app
            .config()
            .plugins
            .0
            .get("updater")
            .and_then(|config| config["endpoints"].as_array())
            .is_some_and(|endpoints| !endpoints.is_empty());
        let message = if configured {
            match app.updater() {
                Ok(updater) => match updater.check().await {
                    Ok(Some(update)) => format!(
                        "Preview {} is available. Use the separately published preview installer.",
                        update.version
                    ),
                    Ok(None) => "This preview is up to date.".into(),
                    Err(_) => "Could not check the preview update feed.".into(),
                },
                Err(_) => "The preview update feed is invalid.".into(),
            }
        } else {
            "This local preview has no update feed.".into()
        };
        app.dialog()
            .message(message)
            .title("Nerdflix Desktop Preview")
            .show(|_| {});
    });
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

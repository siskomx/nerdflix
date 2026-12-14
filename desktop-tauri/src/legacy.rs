use serde::Deserialize;
use std::{fs::File, io::Read, path::Path};
use tauri::{AppHandle, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::{Connection, address, connect_addresses};

#[derive(Deserialize)]
struct ElectronSettings {
    url: String,
    #[serde(default)]
    alt: Vec<String>,
}

fn parse(bytes: &[u8]) -> Result<Vec<String>, String> {
    let settings: ElectronSettings = serde_json::from_slice(bytes)
        .map_err(|_| "Choose Electron's server.json settings file.")?;
    let mut endpoints = vec![address(&settings.url)?];
    for candidate in settings
        .alt
        .into_iter()
        .filter_map(|candidate| address(&candidate).ok())
    {
        if !endpoints.contains(&candidate) {
            endpoints.push(candidate);
        }
    }
    Ok(endpoints)
}

fn read_settings(path: &Path) -> Result<Vec<String>, String> {
    const MAX_BYTES: u64 = 64 << 10;
    let mut bytes = Vec::new();
    let mut file = File::open(path)
        .map_err(|_| "Could not open Electron's server settings.")?
        .take(MAX_BYTES + 1);
    file.read_to_end(&mut bytes)
        .map_err(|_| "Could not read Electron's server settings.")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Electron's server settings file is too large.".into());
    }
    parse(&bytes)
}

#[tauri::command]
pub async fn import_electron_server(
    app: AppHandle,
    window: WebviewWindow,
    connection: State<'_, Connection>,
) -> Result<(), String> {
    if window.label() != "setup" {
        return Err("Open the local connection window.".into());
    }
    let (selection, picked) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_parent(&window)
        .set_title("Choose Electron's server.json")
        .add_filter("Nerdflix server settings", &["json"])
        .pick_file(move |path| {
            let _ = selection.send(path);
        });
    let Some(path) = picked
        .await
        .map_err(|_| "The file dialog closed unexpectedly.")?
    else {
        return Ok(());
    };
    let path = path
        .into_path()
        .map_err(|_| "Choose a file on this computer.")?;
    let addresses = tokio::task::spawn_blocking(move || read_settings(&path))
        .await
        .map_err(|_| "Could not import the server settings.")??;
    let _guard = connection.guard.lock().await;
    connect_addresses(&app, &window, &connection, addresses).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_only_valid_deduplicated_server_addresses() {
        let settings = br#"{"url":"http://192.168.1.1:8080","alt":["https://media.example.test/web","file:///tmp","http://user:password@192.168.1.1","https://media.example.test"],"token":"fixture"}"#;
        assert_eq!(
            parse(settings).unwrap(),
            ["http://192.168.1.1:8080", "https://media.example.test"]
        );
        assert!(parse(br#"{"url":"file:///tmp"}"#).is_err());
        assert!(parse(br#"{"token":"fixture"}"#).is_err());
    }
}

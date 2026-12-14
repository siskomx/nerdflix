use std::sync::Mutex;

use nerdflix_agent::{
    optical::{self, DiscImport, DiscSelection, DiscSource},
    transfer,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State, WebviewWindow, ipc::Channel};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{oneshot, watch};

use crate::Connection;

#[derive(Default)]
pub struct Active {
    guard: tokio::sync::Mutex<()>,
    cancel: Mutex<Option<watch::Sender<bool>>>,
    selection: Mutex<Option<Destination>>,
    preferred_disc: Mutex<Option<String>>,
}

impl Active {
    pub fn prefer_disc(&self, drive: String) {
        if let Ok(mut preferred) = self.preferred_disc.lock() {
            *preferred = Some(drive);
        }
    }
}

struct Destination {
    server: String,
    token: String,
    library_ids: Vec<u64>,
}

#[derive(Clone, Serialize)]
pub struct Progress {
    file: usize,
    files: usize,
    sent: u64,
    total: u64,
}

fn upload_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "upload" {
        Ok(())
    } else {
        Err("Open the local Add to library window.".into())
    }
}

#[tauri::command]
pub async fn upload_libraries(
    window: WebviewWindow,
    connection: State<'_, Connection>,
    active: State<'_, Active>,
    token: String,
) -> Result<serde_json::Value, String> {
    upload_window(&window)?;
    let _guard = active
        .guard
        .try_lock()
        .map_err(|_| "A transfer is already in progress.")?;
    active
        .selection
        .lock()
        .map_err(|_| "Transfer unavailable.")?
        .take();
    let base = connection
        .saved()
        .await
        .into_iter()
        .next()
        .ok_or("Connect to a server first.")?;
    let data = transfer::libraries(&connection.client, &base, &token)
        .await
        .map_err(|e| e.to_string())?;
    let libraries = data.as_array().ok_or("Expected a list of libraries.")?;
    let library_ids = libraries
        .iter()
        .filter_map(|library| library["id"].as_u64())
        .collect();
    *active
        .selection
        .lock()
        .map_err(|_| "Transfer unavailable.")? = Some(Destination {
        server: base.clone(),
        token,
        library_ids,
    });
    let inspect_disc = active
        .preferred_disc
        .lock()
        .is_ok_and(|drive| drive.is_some());
    Ok(serde_json::json!({"server": base, "libraries": libraries, "inspectDisc": inspect_disc}))
}

#[tauri::command]
pub async fn upload_files(
    app: AppHandle,
    window: WebviewWindow,
    connection: State<'_, Connection>,
    active: State<'_, Active>,
    library: u64,
    progress: Channel<Progress>,
) -> Result<Option<usize>, String> {
    upload_window(&window)?;
    let _guard = active
        .guard
        .try_lock()
        .map_err(|_| "A transfer is already in progress.")?;
    let destination = destination_for(&active, library)?;
    let (selection, picked) = oneshot::channel();
    app.dialog()
        .file()
        .set_parent(&window)
        .set_title("Choose files to upload")
        .pick_files(move |paths| {
            let _ = selection.send(paths);
        });
    let Some(paths) = picked
        .await
        .map_err(|_| "The file dialog closed unexpectedly.")?
    else {
        *active
            .selection
            .lock()
            .map_err(|_| "Transfer unavailable.")? = Some(destination);
        return Ok(None);
    };
    let base = destination.server;
    let token = destination.token;
    let paths = paths
        .into_iter()
        .map(|path| path.into_path())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "Choose files available on this computer.")?;
    let (cancel, mut cancelled) = watch::channel(false);
    *active.cancel.lock().map_err(|_| "Transfer unavailable.")? = Some(cancel);
    let count = paths.len();
    let batch = async {
        for (index, path) in paths.iter().enumerate() {
            let events = progress.clone();
            transfer::upload(
                &connection.client,
                &base,
                &token,
                library,
                path,
                move |sent, total| {
                    let _ = events.send(Progress {
                        file: index + 1,
                        files: count,
                        sent,
                        total,
                    });
                },
            )
            .await
            .map_err(|e| e.to_string())?;
        }
        Ok::<_, String>(())
    };
    let outcome = tokio::select! {
        result = batch => result,
        _ = cancelled.wait_for(|stop| *stop) => Err("Upload cancelled.".into()),
    };
    active
        .cancel
        .lock()
        .map_err(|_| "Transfer unavailable.")?
        .take();
    outcome?;
    if count > 0 {
        transfer::scan(&connection.client, &base, &token)
            .await
            .map_err(|error| format!("Files uploaded, but scanning failed: {error}"))?;
    }
    Ok(Some(count))
}

fn destination_for(active: &Active, library: u64) -> Result<Destination, String> {
    active
        .selection
        .lock()
        .map_err(|_| "Transfer unavailable.")?
        .take()
        .filter(|choice| choice.library_ids.contains(&library))
        .ok_or_else(|| "Load libraries and choose a destination first.".into())
}

#[derive(Serialize)]
pub struct DiscSources {
    sources: Vec<DiscSource>,
    preferred: Option<String>,
}

#[tauri::command]
pub async fn upload_disc_sources(
    window: WebviewWindow,
    active: State<'_, Active>,
) -> Result<DiscSources, String> {
    upload_window(&window)?;
    let sources = optical::disc_sources()
        .await
        .map_err(|error| error.to_string())?;
    let preferred = active
        .preferred_disc
        .lock()
        .map_err(|_| "Disc selection unavailable.")?
        .take();
    Ok(DiscSources { sources, preferred })
}

#[tauri::command]
pub async fn upload_disc_titles(
    window: WebviewWindow,
    drive: String,
) -> Result<optical::Disc, String> {
    upload_window(&window)?;
    let sources = optical::disc_sources()
        .await
        .map_err(|error| error.to_string())?;
    if !sources
        .iter()
        .any(|source| source.drive == drive && matches!(source.kind, "dvd" | "bluray"))
    {
        return Err("Choose a drive containing a DVD or Blu-ray disc.".into());
    }
    optical::video_titles(&drive)
        .await
        .map_err(|error| error.to_string())
}

#[derive(Deserialize)]
pub struct DiscRequest {
    library: u64,
    drive: String,
    selection: DiscSelection,
}

#[tauri::command]
pub async fn upload_disc(
    window: WebviewWindow,
    active: State<'_, Active>,
    connection: State<'_, Connection>,
    request: DiscRequest,
    progress: Channel<String>,
) -> Result<usize, String> {
    upload_window(&window)?;
    let _guard = active
        .guard
        .try_lock()
        .map_err(|_| "A transfer is already in progress.")?;
    let (cancel, mut cancelled) = watch::channel(false);
    *active.cancel.lock().map_err(|_| "Transfer unavailable.")? = Some(cancel);
    let outcome = async {
        let sources = tokio::select! {
            result = optical::disc_sources() => result.map_err(|error| error.to_string())?,
            _ = cancelled.wait_for(|stop| *stop) => return Err("Disc import cancelled.".into()),
        };
        let audio = matches!(request.selection, DiscSelection::Audio { .. });
        if !sources
            .iter()
            .any(|source| source.drive == request.drive && (source.kind == "audio") == audio)
        {
            return Err("The selected drive no longer has the selected disc type.".into());
        }
        let destination = destination_for(&active, request.library)?;
        optical::import_disc(
            &connection.client,
            DiscImport {
                base: &destination.server,
                token: &destination.token,
                library: request.library,
                drive: &request.drive,
                selection: request.selection,
            },
            cancelled,
            move |message| {
                let _ = progress.send(message.to_owned());
            },
        )
        .await
        .map_err(|error| error.to_string())
    }
    .await;
    active
        .cancel
        .lock()
        .map_err(|_| "Transfer unavailable.")?
        .take();
    outcome
}

#[tauri::command]
pub async fn cancel_upload(window: WebviewWindow, active: State<'_, Active>) -> Result<(), String> {
    upload_window(&window)?;
    if let Some(cancel) = active
        .cancel
        .lock()
        .map_err(|_| "Transfer unavailable.")?
        .take()
    {
        let _ = cancel.send(true);
    }
    Ok(())
}

//! The local setup view can ask a registered player for catalog data. All HTTP
//! requests and credentials stay in that player's isolated webview.
use super::{Connection, activate, build_player, local_document};
use nerdflix_library_core::library_selection::{
    LibraryMode, LibrarySource, RunningLibrary, select_libraries,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use uuid::Uuid;

const SOURCE: &str = include_str!("../../web/combined-source.js");

pub(super) async fn evaluate(player: &WebviewWindow, script: String) -> Result<Value, String> {
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    player
        .eval_with_callback(script, move |result| {
            let _ = tx.try_send(result);
        })
        .map_err(|_| "Player unavailable")?;
    let raw = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .map_err(|_| "Player busy")?
        .ok_or("Player closed")?;
    serde_json::from_str(&raw).map_err(|_| "Invalid player response".into())
}

fn allow_combined(window: &WebviewWindow, connection: &Connection) -> Result<(), String> {
    if !connection.independent_servers
        || window.label() != "setup"
        || !window
            .url()
            .is_ok_and(|url| local_document(&url, "/index.html"))
    {
        return Err("Open the local library selector".into());
    }
    Ok(())
}

async fn library_context(app: &AppHandle) -> (LibraryMode, Option<RunningLibrary>) {
    #[cfg(all(windows, feature = "hybrid-host"))]
    if let Some(host) = app.try_state::<super::local_host::LocalHost>() {
        let (mode, origin) = host.library_context().await;
        let local = origin.and_then(|origin| {
            let url = app.get_webview_window("local-player")?.url().ok()?;
            (url.origin().ascii_serialization() == origin).then(|| RunningLibrary {
                id: "local".into(),
                origin,
            })
        });
        return (mode, local);
    }
    let _ = app;
    (LibraryMode::Client, None)
}

async fn validate_context(
    app: &AppHandle,
    mode: LibraryMode,
    origin: Option<&str>,
) -> Result<(), String> {
    let (current_mode, local) = library_context(app).await;
    if mode != current_mode || origin != local.as_ref().map(|local| local.origin.as_str()) {
        return Err("Server settings changed. Reopen All libraries.".into());
    }
    if mode != LibraryMode::Client && local.is_none() {
        return Err("Start This device first".into());
    }
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct LibraryChoice {
    id: String,
    label: String,
    origin: String,
}

#[derive(Deserialize)]
pub(crate) struct PeerSelection {
    id: String,
    session: String,
}

#[derive(Serialize)]
pub(crate) struct LibraryChoices {
    mode: LibraryMode,
    choices: Vec<LibraryChoice>,
    selected: Vec<String>,
}

#[tauri::command]
pub(crate) async fn combined_sources(
    window: WebviewWindow,
    connection: State<'_, Connection>,
    requested: Vec<PeerSelection>,
) -> Result<LibraryChoices, String> {
    allow_combined(&window, &connection)?;
    let app = window.app_handle();
    let (mode, local) = library_context(app).await;
    let mut choices = Vec::new();
    let mut sources = Vec::new();
    if let Some(local) = &local {
        choices.push(LibraryChoice {
            id: local.id.clone(),
            label: "This device".into(),
            origin: local.origin.clone(),
        });
        sources.push(LibrarySource {
            id: local.id.clone(),
            origin: local.origin.clone(),
            local: true,
            authenticated: true,
        });
    }
    if mode != LibraryMode::Server && (mode == LibraryMode::Client || local.is_some()) {
        for library in connection.registry().await?.libraries() {
            let authenticated = if mode == LibraryMode::Mesh {
                if let Some(peer) = requested.iter().find(|peer| peer.id == library.id)
                    && let Ok(session) = Uuid::parse_str(&peer.session)
                    && let Some(player) = app.get_webview_window(&library.window_label())
                {
                    let origin = json!(library.origin);
                    let name = json!(session.simple().to_string());
                    evaluate(&player, format!(
                        "(() => location.origin === {origin} && globalThis.__nfCombined?.name === {name} && globalThis.__nfCombined.run.authorized())()"
                    )).await.is_ok_and(|value| value == true)
                } else {
                    false
                }
            } else {
                // Client-only browsing still opens saved players and checks their profiles on load.
                true
            };
            choices.push(LibraryChoice {
                id: library.id.clone(),
                label: library.label.clone(),
                origin: library.origin.clone(),
            });
            sources.push(LibrarySource {
                id: library.id.clone(),
                origin: library.origin.clone(),
                local: false,
                authenticated,
            });
        }
    }
    let picked: Vec<_> = requested.into_iter().map(|peer| peer.id).collect();
    let Ok(selected) = select_libraries(mode, &sources, local.as_ref(), &picked) else {
        return Ok(LibraryChoices {
            mode,
            choices: Vec::new(),
            selected: Vec::new(),
        });
    };
    let (latest_mode, latest_local) = library_context(app).await;
    if mode != latest_mode
        || local.as_ref().map(|local| &local.origin)
            != latest_local.as_ref().map(|local| &local.origin)
    {
        return Err("Server settings changed. Reopen All libraries.".into());
    }
    Ok(LibraryChoices {
        mode,
        choices,
        selected: selected.into_iter().map(str::to_owned).collect(),
    })
}

#[tauri::command]
pub(crate) fn combined_batch(
    window: WebviewWindow,
    connection: State<'_, Connection>,
    input: String,
) -> Result<String, String> {
    allow_combined(&window, &connection)?;
    Ok(nerdflix_library_core::dispatch_json(&input))
}

#[tauri::command]
pub(crate) async fn combined_library(
    window: WebviewWindow,
    connection: State<'_, Connection>,
    id: String,
    session: String,
    request: Value,
    mode: LibraryMode,
    local_origin: Option<String>,
) -> Result<Value, String> {
    allow_combined(&window, &connection)?;
    let app = window.app_handle();
    validate_context(app, mode, local_origin.as_deref()).await?;
    let op = request["op"].as_str().ok_or("Invalid request")?;
    let mesh_peer = mode == LibraryMode::Mesh && id != "local";
    let (player, origin) = if id == "local" {
        let origin = local_origin.clone().ok_or("Start This device first")?;
        let p = app
            .get_webview_window("local-player")
            .ok_or("Start This device first")?;
        (p, origin)
    } else {
        if !super::allows_remote_libraries(app).await {
            return Err(
                "Select Client only or Mesh in Nerdflix Settings to use paired libraries.".into(),
            );
        }
        let mut lib = connection
            .registry()
            .await?
            .libraries()
            .iter()
            .find(|v| v.id == id)
            .cloned()
            .ok_or("Unknown library")?;
        let label = lib.window_label();
        let moved = lib.has_alternates()
            && (op == "authorize" || !mesh_peer && op == "home")
            && !connection.reachable(&lib.origin).await;
        if moved || app.get_webview_window(&label).is_none() {
            if mesh_peer && op != "authorize" {
                return Err("Select the signed-in library first".into());
            }
            let found = connection.settle(app, &lib).await.ok_or("Offline")?;
            let _guard = connection.guard.lock().await;
            validate_context(app, mode, local_origin.as_deref()).await?;
            let mut registry = connection.registry().await?;
            let previous = lib.origin;
            lib = registry.activate(&id, &found).ok_or("Library removed")?;
            if lib.origin != previous {
                registry
                    .save(&connection.config)
                    .await
                    .map_err(|e| e.to_string())?;
                super::close_stale(app, &lib).await?;
            }
            if app.get_webview_window(&label).is_none() {
                let dir = lib.browser_directory(&connection.web_data);
                tokio::fs::create_dir_all(&dir)
                    .await
                    .map_err(|_| "Cannot open profile")?;
                build_player(app, &label, &lib.label, &lib.origin, dir, false)
                    .map_err(|_| "Cannot open library")?;
            }
        }
        (
            app.get_webview_window(&label).ok_or("Player closed")?,
            lib.origin,
        )
    };
    let key = json!(format!("nf_{}", Uuid::new_v4().simple()));
    let session = json!(
        Uuid::parse_str(&session)
            .map_err(|_| "Invalid session")?
            .simple()
            .to_string()
    );
    let factory = SOURCE
        .strip_prefix("export default ")
        .ok_or("Invalid catalog module")?;
    let script = format!(
        r#"(() => {{
        if (location.origin !== {} || document.readyState === "loading") return false;
        const name = {session};
        const op = {};
        if (globalThis.__nfCombined?.name !== name) {{
          if ({mesh_peer} ? op !== "authorize" : !["home","search","watchlist","movies","shows","episodes"].includes(op)) return false;
          globalThis.__nfCombined = {{name, run: ({factory})(true)}};
        }}
        if ({mesh_peer} && op !== "authorize" && !globalThis.__nfCombined.run.authorized()) return false;
        const key = {key};
        const expire = setTimeout(() => delete globalThis[key], 10000);
        globalThis.__nfCombined.run({request}).then(value => {{ globalThis[key] = value; }});
        return true;
    }})()"#,
        json!(origin),
        json!(op),
    );
    let mut started = false;
    for _ in 0..70 {
        if !started {
            validate_context(app, mode, local_origin.as_deref()).await?;
            started = evaluate(&player, script.clone()).await? == true;
            if !started && (matches!(op, "open" | "save") || mesh_peer && op != "authorize") {
                return Err("Refresh libraries first".into());
            }
        } else {
            let mut result = evaluate(&player, format!(
                "(() => {{ const value = globalThis[{key}]; if (value) delete globalThis[{key}]; return value || null; }})()"
            )).await?;
            if !result.is_null() {
                validate_context(app, mode, local_origin.as_deref()).await?;
                if id == "local" && result.is_object() {
                    result["localOrigin"] = json!(origin);
                } else if result.is_object() {
                    result["origin"] = json!(origin);
                }
                if op == "open" && result["data"].is_object() {
                    if id != "local" {
                        let prev = connection
                            .active_remote
                            .lock()
                            .unwrap()
                            .replace(player.label().to_owned());
                        if let Some(prev) = prev.filter(|x| x != player.label())
                            && let Some(other) = app.get_webview_window(&prev)
                        {
                            let _ = other.hide();
                        }
                    }
                    activate(app, player.label());
                }
                return Ok(result);
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err("Library timed out".into())
}

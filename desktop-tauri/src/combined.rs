//! The local setup view can ask a registered player for catalog data. All HTTP
//! requests and credentials stay in that player's isolated webview.
use super::{Connection, activate, build_player, local_document};
use serde_json::{Value, json};
use std::time::Duration;
use tauri::{Manager, State, WebviewWindow};
use uuid::Uuid;

const SOURCE: &str = include_str!("../../web/combined-source.js");

async fn evaluate(player: &WebviewWindow, script: String) -> Result<Value, String> {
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
        || !window.url().is_ok_and(|url| local_document(&url, "/index.html"))
    {
        return Err("Open the local library selector".into());
    }
    Ok(())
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
) -> Result<Value, String> {
    allow_combined(&window, &connection)?;
    let app = window.app_handle();
    let (player, origin) = if id == "local" {
        let p = app
            .get_webview_window("local-player")
            .ok_or("Start This device first")?;
        let url = p.url().map_err(|_| "Local server unavailable")?;
        if url.host_str() != Some("127.0.0.1") {
            return Err("Unexpected local address".into());
        }
        (p, url.origin().ascii_serialization())
    } else {
        if !super::allows_remote_libraries(app).await {
            return Err("Select Client only or Mesh in Nerdflix Settings to use paired libraries.".into());
        }
        let lib = connection
            .registry()
            .await?
            .libraries()
            .iter()
            .find(|v| v.id == id)
            .cloned()
            .ok_or("Unknown library")?;
        let label = lib.window_label();
        if app.get_webview_window(&label).is_none() {
            if !connection.reachable(&lib.origin).await {
                return Err("Offline".into());
            }
            let _guard = connection.guard.lock().await;
            if !connection
                .registry()
                .await?
                .libraries()
                .iter()
                .any(|l| l.id == id)
            {
                return Err("Library removed".into());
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
    let op = request["op"].as_str().ok_or("Invalid request")?;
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
        if (globalThis.__nfCombined?.name !== name) {{
          if (!["home","search","watchlist"].includes({})) return false;
          globalThis.__nfCombined = {{name, run: ({factory})()}};
        }}
        const key = {key};
        const expire = setTimeout(() => delete globalThis[key], 10000);
        globalThis.__nfCombined.run({request}).then(value => {{ globalThis[key] = value; }});
        return true;
    }})()"#,
        json!(origin),
        json!(op)
    );
    let mut started = false;
    for _ in 0..70 {
        if !started {
            started = evaluate(&player, script.clone()).await? == true;
            if !started && matches!(op, "open" | "save") {
                return Err("Refresh libraries first".into());
            }
        } else {
            let mut result = evaluate(&player, format!(
                "(() => {{ const value = globalThis[{key}]; if (value) delete globalThis[{key}]; return value || null; }})()"
            )).await?;
            if !result.is_null() {
                if id == "local" && result.is_object() {
                    result["localOrigin"] = json!(origin);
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

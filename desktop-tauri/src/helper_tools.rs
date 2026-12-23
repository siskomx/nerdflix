use nerdflix_agent::{Helper, HelperStatus};
use tauri::{AppHandle, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[derive(Default)]
pub struct Installer(tokio::sync::Mutex<()>);

fn sharing(window: &WebviewWindow) -> Result<bool, String> {
    match window.label() {
        "upload" => Ok(false),
        "sharing" | "setup" => Ok(true),
        _ => Err("Open the local Add to library or sharing window.".into()),
    }
}

#[tauri::command]
pub fn helper_status(window: WebviewWindow) -> Result<Vec<HelperStatus>, String> {
    Ok(nerdflix_agent::helper_status(sharing(&window)?))
}

#[tauri::command]
pub async fn install_helper(
    app: AppHandle,
    window: WebviewWindow,
    installer: State<'_, Installer>,
    helper: Helper,
) -> Result<bool, String> {
    if sharing(&window)? && helper != Helper::Ffmpeg {
        return Err("Only FFmpeg is available from the sharing window.".into());
    }
    let _guard = installer
        .0
        .try_lock()
        .map_err(|_| "A helper installation is already in progress.")?;
    if helper.installed() {
        return Ok(true);
    }
    if !nerdflix_agent::can_install_helpers() {
        return Err("Windows Package Manager is unavailable.".into());
    }
    let (answer, confirmed) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(format!(
            "Install {} through Windows Package Manager? WinGet will download {} and accept its source and package agreements.",
            helper.name(), helper.package()
        ))
        .title("Install media helper")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom("Install".into(), "Cancel".into()))
        .parent(&window)
        .show(move |agree| { let _ = answer.send(agree); });
    if !confirmed.await.unwrap_or(false) {
        return Ok(false);
    }
    nerdflix_agent::install_helper(helper)
        .await
        .map_err(|error| error.to_string())?;
    Ok(true)
}

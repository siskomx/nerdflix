use nerdflix_agent::device::DeviceLibrary;
use serde_json::Value;
use tauri::{Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

#[derive(Default)]
pub struct LocalDevice(tokio::sync::OnceCell<DeviceLibrary>);

#[tauri::command]
pub async fn device_library(
    window: WebviewWindow,
    state: State<'_, LocalDevice>,
    method: String,
    args: Value,
) -> Result<Value, String> {
    if window.label() != "device-library"
        || !window
            .url()
            .is_ok_and(|url| super::local_document(&url, "/device-library.html"))
    {
        return Err("Open the bundled device library".into());
    }
    let app = window.app_handle();
    let path = app
        .state::<super::Connection>()
        .web_data
        .join("private-device");
    let library = state
        .0
        .get_or_try_init(|| DeviceLibrary::open(path))
        .await
        .map_err(|error| error.to_string())?;
    let chosen = if method == "add" {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.dialog()
            .file()
            .set_parent(&window)
            .set_title("Choose a device media folder")
            .pick_folder(move |chosen| {
                let _ = tx.send(chosen.and_then(|path| path.into_path().ok()));
            });
        rx.await.map_err(|_| "The folder chooser closed")?
    } else {
        None
    };
    library
        .action(method, args, chosen)
        .await
        .map_err(|error| error.to_string())
}

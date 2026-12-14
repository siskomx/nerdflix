use nerdflix_agent::optical;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};

pub fn choose(app: &AppHandle) {
    let handle = app.clone();
    app.dialog()
        .file()
        .set_title("Choose a DVD or Blu-ray drive or folder")
        .pick_folder(move |selection| {
            let Some(selection) = selection else { return };
            match selection.into_path() {
                Ok(path) => play(handle, path),
                Err(_) => show_error(&handle, "Choose a drive or folder on this computer."),
            }
        });
}

fn show_error(app: &AppHandle, error: impl Into<String>) {
    app.dialog()
        .message(error)
        .title("Disc playback")
        .kind(MessageDialogKind::Error)
        .show(|_| {});
}

fn play(app: AppHandle, path: std::path::PathBuf) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = optical::play_folder(path).await {
            show_error(&app, error.to_string());
        }
    });
}

pub fn watch(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = optical::watch_discs(|disc| show_inserted(app.clone(), disc)).await {
            eprintln!("Cannot monitor optical drives: {error}");
        }
    });
}

fn show_inserted(app: AppHandle, disc: optical::DiscSource) {
    let media = match disc.kind {
        "audio" => "Audio CD",
        "dvd" => "DVD",
        "bluray" => "Blu-ray disc",
        _ => "Data disc",
    };
    let playable = matches!(disc.kind, "dvd" | "bluray");
    let buttons = if playable {
        MessageDialogButtons::YesNoCancelCustom(
            "Play".into(),
            "Import to library".into(),
            "Not now".into(),
        )
    } else if disc.kind == "audio" {
        MessageDialogButtons::OkCancelCustom("Import to library".into(), "Not now".into())
    } else {
        MessageDialogButtons::Ok
    };
    let handle = app.clone();
    app.dialog()
        .message(format!("{media} ready in {}", disc.drive))
        .title("Optical disc")
        .buttons(buttons)
        .show_with_result(move |result| match result {
            MessageDialogResult::Custom(ref label) if label == "Play" && playable => {
                play(handle, drive_path(&disc.drive));
            }
            MessageDialogResult::Yes if playable => play(handle, drive_path(&disc.drive)),
            MessageDialogResult::Custom(ref label) if label == "Import to library" => {
                open_import(&handle, disc.drive);
            }
            MessageDialogResult::No if playable => open_import(&handle, disc.drive),
            MessageDialogResult::Ok if disc.kind == "audio" => open_import(&handle, disc.drive),
            _ => {}
        });
}

fn drive_path(drive: &str) -> std::path::PathBuf {
    std::path::PathBuf::from(format!("{drive}\\"))
}

fn open_import(app: &AppHandle, drive: String) {
    app.state::<crate::upload::Active>().prefer_disc(drive);
    crate::show_local(app, "upload", "Add to library");
}

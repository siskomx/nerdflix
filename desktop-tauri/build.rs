fn main() {
    for asset in ["combined.js", "combined.css"] {
        let source = format!("../web/{asset}");
        println!("cargo:rerun-if-changed={source}");
        std::fs::copy(&source, format!("ui/{asset}")).expect("bundle shared library view");
    }
    let manifest = tauri_build::AppManifest::new().commands(&[
        "connect",
        "find_servers",
        "remembered_servers",
        "combined_library",
        "combined_batch",
        "manage_saved_library",
        "local_library",
        "import_electron_server",
        "upload_libraries",
        "upload_files",
        "upload_disc_sources",
        "helper_status",
        "install_helper",
        "upload_disc_titles",
        "upload_disc",
        "cancel_upload",
        "share_start",
        "share_status",
        "share_stop",
        "share_find_tuners",
        "share_pick",
        "share_remove",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("build desktop preview");
}

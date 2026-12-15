fn main() {
    for asset in ["browser.html", "browser.css", "browser.js"] {
        let source = format!("../desktop/{asset}");
        println!("cargo:rerun-if-changed={source}");
        std::fs::copy(source, format!("ui/{asset}")).expect("bundle browser toolbar");
    }
    for asset in ["combined.js", "combined.css"] {
        let source = format!("../web/{asset}");
        println!("cargo:rerun-if-changed={source}");
        std::fs::copy(&source, format!("ui/{asset}")).expect("bundle shared library view");
    }
    for asset in [
        "local.html",
        "local.js",
        "device-library.js",
        "device-library.css",
        "library-engine.js",
        "library-wasm/library_core.js",
        "library-wasm/library_core_bg.wasm",
    ] {
        let source = format!("../web/{asset}");
        let name = if asset == "local.html" {
            "device-library.html"
        } else {
            asset
        };
        let output = std::path::Path::new("ui").join(name);
        println!("cargo:rerun-if-changed={source}");
        std::fs::create_dir_all(output.parent().expect("bundle directory"))
            .expect("prepare device bundle");
        std::fs::copy(source, output).expect("copy shared device asset");
    }
    let manifest = tauri_build::AppManifest::new().commands(&[
        "connect",
        "browser_control",
        "find_servers",
        "remembered_servers",
        "combined_library",
        "combined_batch",
        "combined_sources",
        "manage_saved_library",
        "local_library",
        "host_settings",
        "device_library",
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
        "share_ask",
        "share_wait",
        "share_find_tuners",
        "share_pick",
        "share_remove",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("build desktop preview");
}

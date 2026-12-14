use std::{
    io,
    path::{Path, PathBuf},
};

use nerdflix_client::http_origin;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Library {
    pub(crate) id: String,
    pub(crate) origin: String,
    pub(crate) label: String,
    #[serde(default)]
    shared_browser: bool,
}

#[cfg(all(test, windows, feature = "hybrid-host"))]
#[test]
fn desktop_library_registry_retains_names_and_isolates_forgotten_sign_ins() {
    tauri::async_runtime::block_on(async {
        let fixture = tempfile::tempdir().unwrap();
        let legacy = fixture.path().join("servers.json");
        let browser = fixture.path().join("webview");
        let a = "http://127.0.0.1:49001";
        let b = "http://127.0.0.1:49002";
        let original = serde_json::to_vec(&[a, a, b]).unwrap();
        tokio::fs::write(&legacy, &original).await.unwrap();

        let mut registry = Registry::load(&legacy).await.unwrap();
        let first = registry.libraries()[0].clone();
        let second = registry.libraries()[1].clone();
        assert_eq!(first.origin, a);
        assert_ne!(first.id, second.id);
        assert_eq!(first.browser_directory(&browser), browser);
        registry.rename(&first.id, "Living room").unwrap();
        registry.select(b);
        registry.save(&legacy).await.unwrap();
        let mut registry = Registry::load(&legacy).await.unwrap();
        assert_eq!(registry.libraries()[0].id, second.id);
        assert_eq!(registry.libraries()[1].label, "Living room");
        assert_eq!(registry.forget(&first.id).unwrap().id, first.id);
        registry.save(&legacy).await.unwrap();

        let mut registry = Registry::load(&legacy).await.unwrap();
        assert_eq!(registry.libraries().len(), 1);
        let fresh = registry.select(a);
        assert_ne!(fresh.id, first.id);
        assert_ne!(fresh.window_label(), first.window_label());
        assert_ne!(
            fresh.browser_directory(&browser),
            first.browser_directory(&browser)
        );
        assert_eq!(registry.select(b).browser_directory(&browser), browser);
        assert_eq!(tokio::fs::read(&legacy).await.unwrap(), original);
    });
}

impl Library {
    fn new(origin: String, shared_browser: bool) -> Self {
        Self {
            id: Uuid::new_v4().simple().to_string(),
            label: origin.clone(),
            origin,
            shared_browser,
        }
    }

    pub(crate) fn window_label(&self) -> String {
        format!("player-{}", self.id)
    }

    pub(crate) fn browser_directory(&self, base: &Path) -> PathBuf {
        if self.shared_browser {
            base.to_owned()
        } else {
            base.with_file_name("library-webviews").join(&self.id)
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
pub(crate) struct Registry {
    libraries: Vec<Library>,
}

impl Registry {
    pub(crate) async fn load(legacy: &Path) -> io::Result<Self> {
        let path = legacy.with_file_name("server-registry.json");
        match tokio::fs::read(path).await {
            Ok(bytes) => {
                let registry: Self = serde_json::from_slice(&bytes)?;
                if registry.libraries.iter().any(|entry| {
                    !Uuid::parse_str(&entry.id).is_ok_and(|id| id.simple().to_string() == entry.id)
                        || http_origin(&entry.origin).as_deref() != Some(entry.origin.as_str())
                }) {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Invalid saved library",
                    ));
                }
                Ok(registry)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let mut registry = Self::default();
                match tokio::fs::read(legacy).await {
                    Ok(bytes) => {
                        let old: Vec<String> = serde_json::from_slice(&bytes)?;
                        for origin in old.iter().filter_map(|origin| http_origin(origin)) {
                            if !registry
                                .libraries
                                .iter()
                                .any(|entry| entry.origin == origin)
                            {
                                registry.libraries.push(Library::new(origin, true));
                            }
                        }
                        registry.save(legacy).await?;
                    }
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e),
                }
                Ok(registry)
            }
            Err(e) => Err(e),
        }
    }

    pub(crate) async fn save(&self, legacy: &Path) -> io::Result<()> {
        let path = legacy.with_file_name("server-registry.json");
        let pending = path.with_extension("tmp");
        tokio::fs::write(&pending, serde_json::to_vec(self)?).await?;
        tokio::fs::rename(pending, path).await
    }

    pub(crate) fn libraries(&self) -> &[Library] {
        &self.libraries
    }

    pub(crate) fn select(&mut self, origin: &str) -> Library {
        let library = self
            .libraries
            .iter()
            .position(|entry| entry.origin == origin)
            .map(|index| self.libraries.remove(index))
            .unwrap_or_else(|| Library::new(origin.to_owned(), false));
        self.libraries.insert(0, library.clone());
        library
    }

    pub(crate) fn rename(&mut self, id: &str, label: &str) -> Result<(), &'static str> {
        let label = label.trim();
        if label.is_empty() || label.chars().count() > 80 {
            return Err("Enter a library name of 1 to 80 characters.");
        }
        let entry = self
            .libraries
            .iter_mut()
            .find(|entry| entry.id == id)
            .ok_or("Choose a saved library.")?;
        entry.label = label.to_owned();
        Ok(())
    }

    pub(crate) fn forget(&mut self, id: &str) -> Option<Library> {
        let index = self.libraries.iter().position(|entry| entry.id == id)?;
        Some(self.libraries.remove(index))
    }
}

//! The file list in Settings: look through the media folder and USB drives, copy, and delete. Never outside /srv/media.

use std::{
    fs::{self, File},
    io::{Read, Write},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
};

use serde_json::{Value, json};

use crate::run::{Result, run};

pub const ROOT: &str = "/srv/media";
/// Made on every new device, with the kind of library each becomes.
pub const FOLDERS: [&str; 5] = ["Movies", "TV Shows", "Home videos", "Music", "Books"];

static COPY: Mutex<Option<Value>> = Mutex::new(None);
static STOP: AtomicBool = AtomicBool::new(false);

/// A path the screen asked for, with every link followed, or an error when it leads anywhere else.
fn inside(root: &Path, path: &str) -> Result<PathBuf> {
    let real = root
        .join(path.trim_start_matches('/'))
        .canonicalize()
        .map_err(|_| "That is gone.".to_owned())?;
    // USB drives are the /media folder, seen through /srv/media/Drives.
    if real.starts_with(root) {
        Ok(real)
    } else {
        Err("That is outside the media folder.".into())
    }
}

pub fn list(path: &str) -> Result<Value> {
    let folder = inside(Path::new(ROOT), path)?;
    let mut entries: Vec<(bool, String, u64)> = fs::read_dir(folder)
        .map_err(|error| error.to_string())?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let data = entry.metadata().ok()?; // does not follow links
            let hidden = name.starts_with('.')
                || ["System Volume Information", "$RECYCLE.BIN", "lost+found"]
                    .contains(&name.as_str());
            (!hidden && !data.is_symlink()).then(|| (data.is_file(), name, data.len()))
        })
        .collect();
    entries.sort_by_key(|(file, name, _)| (*file, name.to_lowercase()));
    Ok(entries
        .into_iter()
        .map(|(file, name, size)| json!({ "name": name, "folder": !file, "size": size }))
        .collect())
}

pub fn space() -> Value {
    let text = run("df", &["--output=size,avail", "-B1", ROOT]).unwrap_or_default();
    let mut numbers = text
        .lines()
        .nth(1)
        .unwrap_or_default()
        .split_whitespace()
        .filter_map(|number| number.parse::<u64>().ok());
    json!({ "size": numbers.next(), "free": numbers.next() })
}

pub fn delete(path: &str) -> Result<()> {
    let target = inside(Path::new(ROOT), path)?;
    let depth = target
        .strip_prefix(ROOT)
        .map_or(0, |rest| rest.components().count());
    let drives = target.starts_with(Path::new(ROOT).join("Drives"));
    // The standard folders, and everything on someone's USB drive, stay.
    if depth < 2 || drives {
        return Err("Only things inside a folder on this device can be deleted here.".into());
    }
    let gone = if target.is_dir() {
        fs::remove_dir_all(&target)
    } else {
        fs::remove_file(&target)
    };
    gone.map_err(|error| error.to_string())
}

fn size(path: &Path) -> u64 {
    match fs::symlink_metadata(path) {
        Ok(data) if data.is_dir() => fs::read_dir(path)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| size(&entry.path()))
            .sum(),
        Ok(data) if data.is_file() => data.len(),
        _ => 0,
    }
}

/// Starts copying and returns at once. `copying` tells how far it is.
pub fn copy(from: &str, to: &str) -> Result<()> {
    let (from, to) = (inside(Path::new(ROOT), from)?, inside(Path::new(ROOT), to)?);
    let name = from.file_name().ok_or("That cannot be copied.")?.to_owned();
    if !to.is_dir() || to.starts_with(&from) {
        return Err("That cannot be copied there.".into());
    }
    let target = to.join(&name);
    if target.exists() {
        return Err(format!("{} is already there.", name.to_string_lossy()));
    }
    let total = size(&from);
    let free = run("df", &["--output=avail", "-B1", &to.to_string_lossy()])?;
    let free = free
        .lines()
        .nth(1)
        .and_then(|line| line.trim().parse::<u64>().ok())
        .unwrap_or(0);
    // Some room has to stay free for the system itself.
    if total + 500_000_000 > free {
        return Err("There is not enough space.".into());
    }
    let mut state = COPY.lock().unwrap();
    if state.as_ref().is_some_and(|state| state["end"].is_null()) {
        return Err("Something else is being copied. Wait for it or stop it.".into());
    }
    *state = Some(json!({ "name": name.to_string_lossy(), "done": 0, "total": total }));
    drop(state);
    STOP.store(false, Ordering::Relaxed);
    thread::spawn(move || {
        let part = to.join(format!(".copying-{}", name.to_string_lossy()));
        let mut done = 0;
        let result = copy_tree(&from, &part, &mut |step| {
            done += step;
            if let Some(state) = COPY.lock().unwrap().as_mut() {
                state["done"] = json!(done);
            }
        })
        .and_then(|()| fs::rename(&part, &target).map_err(|error| error.to_string()));
        if result.is_err() {
            let _ = fs::remove_dir_all(&part).or_else(|_| fs::remove_file(&part));
        }
        if let Some(state) = COPY.lock().unwrap().as_mut() {
            state["end"] = json!(result.err().unwrap_or_else(|| "ok".into()));
        }
    });
    Ok(())
}

fn copy_tree(from: &Path, to: &Path, step: &mut impl FnMut(u64)) -> Result<()> {
    let say = |error: std::io::Error| format!("{}: {error}", from.display());
    let data = fs::symlink_metadata(from).map_err(say)?;
    if data.is_dir() {
        fs::create_dir(to).map_err(say)?;
        fs::set_permissions(to, fs::Permissions::from_mode(0o2775)).map_err(say)?;
        for entry in fs::read_dir(from).map_err(say)?.flatten() {
            copy_tree(&entry.path(), &to.join(entry.file_name()), step)?;
        }
    } else if data.is_file() {
        let (mut input, mut output) = (
            File::open(from).map_err(say)?,
            File::create(to).map_err(say)?,
        );
        let mut part = vec![0; 1 << 20];
        loop {
            if STOP.load(Ordering::Relaxed) {
                return Err("Stopped.".into());
            }
            let size = input.read(&mut part).map_err(say)?;
            if size == 0 {
                break;
            }
            output.write_all(&part[..size]).map_err(say)?;
            step(size as u64);
        }
        output.sync_all().map_err(say)?;
        fs::set_permissions(to, fs::Permissions::from_mode(0o664)).map_err(say)?;
    }
    Ok(())
}

pub fn copying() -> Value {
    COPY.lock().unwrap().clone().unwrap_or(Value::Null)
}

pub fn stop() {
    STOP.store(true, Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stays_inside_and_copies_whole_folders() {
        let root = std::env::temp_dir().join(format!("nf-files-{}", std::process::id()));
        fs::create_dir_all(root.join("a/b")).unwrap();
        fs::write(root.join("a/b/film"), "film").unwrap();
        std::os::unix::fs::symlink("/etc", root.join("a/way-out")).unwrap();
        let root = root.canonicalize().unwrap();
        assert!(inside(&root, "a/b").is_ok());
        assert!(inside(&root, "/a/b/film").is_ok());
        for bad in ["..", "a/../../", "a/way-out", "a/way-out/passwd", "nothing"] {
            assert!(inside(&root, bad).is_err(), "{bad}");
        }
        let mut copied = 0;
        copy_tree(&root.join("a"), &root.join("c"), &mut |step| copied += step).unwrap();
        assert_eq!((copied, size(&root.join("a"))), (4, 4));
        assert_eq!(fs::read(root.join("c/b/film")).unwrap(), b"film");
        assert!(!root.join("c/way-out").exists());
        fs::remove_dir_all(root).unwrap();
    }
}

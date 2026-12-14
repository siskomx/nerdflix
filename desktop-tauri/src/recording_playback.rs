use std::{
    collections::VecDeque,
    fs::{self, File},
    io,
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant, SystemTime},
};

use nerdflix_server::{DocumentVideo, ReadRegion, StorageItem, StorageProvider};
use windows::{
    Media::{
        MediaProperties::{MediaEncodingProfile, VideoEncodingQuality},
        Transcoding::MediaTranscoder,
    },
    Storage::StorageFile,
    Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
    core::{HSTRING, Interface},
};
use windows_future::{AsyncStatus, IAsyncInfo};

const MAX_OUTPUT: u64 = 512 * 1024 * 1024;
const FREE_RESERVE: u64 = 128 * 1024 * 1024;
const CACHE_ENTRIES: usize = 4;

pub(crate) struct RecordingPlayback {
    recordings: PathBuf,
    cache: tempfile::TempDir,
    exports: Mutex<VecDeque<Export>>,
    converting: Mutex<()>,
}

#[derive(PartialEq, Eq)]
struct Recording {
    path: PathBuf,
    length: u64,
    modified: SystemTime,
}

struct Export {
    recording: Recording,
    max_height: Option<i64>,
    ticket: String,
    file: PathBuf,
    _directory: tempfile::TempDir,
}

impl RecordingPlayback {
    pub(crate) fn new(data: &Path, recordings: &Path) -> io::Result<Self> {
        Ok(Self {
            recordings: recordings.canonicalize()?,
            cache: tempfile::Builder::new()
                .prefix("recording-playback-")
                .tempdir_in(data)?,
            exports: Mutex::default(),
            converting: Mutex::default(),
        })
    }

    fn recording(&self, source: &str, key: &str) -> io::Result<Recording> {
        if source != "recording:"
            || !key.ends_with(".ts")
            || key.starts_with('.')
            || key.contains(['/', '\\', ':', '\0'])
        {
            return Err(io::ErrorKind::NotFound.into());
        }
        let path = self.recordings.join(key);
        if path.canonicalize()? != path {
            return Err(io::ErrorKind::NotFound.into());
        }
        let meta = fs::metadata(&path)?;
        if !meta.is_file() {
            return Err(io::ErrorKind::NotFound.into());
        }
        Ok(Recording {
            path,
            length: meta.len(),
            modified: meta.modified()?,
        })
    }
}

impl StorageProvider for RecordingPlayback {
    fn list(&self, _source: &str) -> io::Result<Vec<StorageItem>> {
        Err(io::ErrorKind::Unsupported.into())
    }

    fn open(&self, _source: &str, _key: &str) -> io::Result<ReadRegion> {
        Err(io::ErrorKind::Unsupported.into())
    }

    fn inspect_video(&self, source: &str, key: &str) -> io::Result<Option<DocumentVideo>> {
        let recording = self.recording(source, key)?;
        let _apartment = Apartment::enter()?;
        let deadline = Instant::now() + Duration::from_secs(2);
        let (_, profile) = open_source(&recording.path, deadline)?;
        let video = profile.Video().map_err(win_error)?;
        let subtype = video
            .Subtype()
            .map_err(win_error)?
            .to_string()
            .to_ascii_lowercase();
        let codec = if subtype == "h264es" {
            "h264".into()
        } else {
            subtype
        };
        let audio = profile
            .Audio()
            .and_then(|a| a.Subtype())
            .ok()
            .map(|name| name.to_string().to_ascii_lowercase());
        Ok(Some(DocumentVideo {
            video: codec,
            audio,
            height: video.Height().map_err(win_error)?.into(),
        }))
    }

    fn prepare_mp4(
        &self,
        source: &str,
        key: &str,
        max_height: Option<i64>,
        encode: bool,
    ) -> io::Result<Option<String>> {
        if !encode {
            return Ok(None);
        }
        let Some(_slot) = self.converting.try_lock().ok() else {
            return Ok(None);
        };
        let recording = self.recording(source, key)?;
        if let Some(ticket) = self.exports.lock().unwrap().iter().find_map(|entry| {
            (entry.recording == recording && entry.max_height == max_height)
                .then(|| entry.ticket.clone())
        }) {
            return Ok(Some(ticket));
        }
        if fs2::available_space(self.cache.path())? < FREE_RESERVE {
            return Ok(None);
        }
        let directory = tempfile::tempdir_in(self.cache.path())?;
        let file = directory.path().join("output.mp4");
        File::create_new(&file)?;
        let _apartment = Apartment::enter()?;
        encode_mp4(&recording.path, &file, max_height)?;
        if self.recording(source, key)? != recording || fs::metadata(&file)?.len() == 0 {
            return Ok(None);
        }
        let ticket = format!("{:032x}", rand::random::<u128>());
        let mut exports = self.exports.lock().unwrap();
        exports.push_front(Export {
            recording,
            max_height,
            ticket: ticket.clone(),
            file,
            _directory: directory,
        });
        exports.truncate(CACHE_ENTRIES);
        Ok(Some(ticket))
    }

    fn open_mp4(&self, source: &str, key: &str, ticket: &str) -> io::Result<ReadRegion> {
        let recording = self.recording(source, key)?;
        let exports = self.exports.lock().unwrap();
        let export = exports
            .iter()
            .find(|entry| entry.ticket == ticket && entry.recording == recording)
            .ok_or(io::ErrorKind::NotFound)?;
        let file = File::open(&export.file)?;
        let length = file.metadata()?.len();
        Ok(ReadRegion {
            file,
            offset: 0,
            length,
        })
    }
}

struct Apartment;

impl Apartment {
    fn enter() -> io::Result<Self> {
        // The storage adapter runs on a blocking worker, away from the Tauri UI.
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(win_error)?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() }
    }
}

fn win_error(error: windows::core::Error) -> io::Error {
    io::Error::other(error)
}

fn wait(
    info: IAsyncInfo,
    deadline: Instant,
    budget: impl Fn() -> io::Result<()>,
) -> io::Result<()> {
    while info.Status().map_err(win_error)? == AsyncStatus::Started {
        let check = if Instant::now() >= deadline {
            Err(io::ErrorKind::TimedOut.into())
        } else {
            budget()
        };
        if let Err(error) = check {
            let _ = info.Cancel();
            return Err(error);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(())
}

fn storage_file(path: &Path, deadline: Instant) -> io::Result<StorageFile> {
    let path = path.as_os_str().encode_wide().collect::<Vec<_>>();
    // WinRT expects a conventional DOS or UNC path rather than a verbatim prefix.
    let dos = "\\\\?\\".encode_utf16().collect::<Vec<_>>();
    let unc = "\\\\?\\UNC\\".encode_utf16().collect::<Vec<_>>();
    let path = if let Some(suffix) = path.strip_prefix(unc.as_slice()) {
        [vec![92, 92], suffix.to_vec()].concat()
    } else {
        path.strip_prefix(dos.as_slice()).unwrap_or(&path).to_vec()
    };
    let op = StorageFile::GetFileFromPathAsync(&HSTRING::from_wide(&path)).map_err(win_error)?;
    wait(op.cast().map_err(win_error)?, deadline, || Ok(()))?;
    op.GetResults().map_err(win_error)
}

fn open_source(path: &Path, deadline: Instant) -> io::Result<(StorageFile, MediaEncodingProfile)> {
    let file = storage_file(path, deadline)?;
    let op = MediaEncodingProfile::CreateFromFileAsync(&file).map_err(win_error)?;
    wait(op.cast().map_err(win_error)?, deadline, || Ok(()))?;
    let profile = op.GetResults().map_err(win_error)?;
    Ok((file, profile))
}

fn encode_mp4(input: &Path, output: &Path, max_height: Option<i64>) -> io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(24);
    let (file, source) = open_source(input, deadline)?;
    let video = source.Video().map_err(win_error)?;
    let original_width = video.Width().map_err(win_error)?;
    let original_height = video.Height().map_err(win_error)?;
    if original_width < 2 || original_height < 2 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let max_height = max_height
        .and_then(|limit| u32::try_from(limit).ok())
        .unwrap_or(1080)
        .min(1080);
    let height = u64::from(original_height.min(max_height))
        .min(1920 * u64::from(original_height) / u64::from(original_width)) as u32
        & !1;
    let width =
        (u64::from(original_width) * u64::from(height) / u64::from(original_height)) as u32 & !1;
    if width < 2 || height < 2 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let profile =
        MediaEncodingProfile::CreateMp4(VideoEncodingQuality::HD720p).map_err(win_error)?;
    let target = profile.Video().map_err(win_error)?;
    target.SetWidth(width).map_err(win_error)?;
    target.SetHeight(height).map_err(win_error)?;
    target
        .SetBitrate((width * height * 5).clamp(450_000, 8_000_000))
        .map_err(win_error)?;
    let target_file = storage_file(output, deadline)?;
    let transcoder = MediaTranscoder::new().map_err(win_error)?;
    transcoder.SetAlwaysReencode(true).map_err(win_error)?;
    let prep = transcoder
        .PrepareFileTranscodeAsync(&file, &target_file, &profile)
        .map_err(win_error)?;
    wait(prep.cast().map_err(win_error)?, deadline, || Ok(()))?;
    let prepared = prep.GetResults().map_err(win_error)?;
    if !prepared.CanTranscode().map_err(win_error)? {
        return Err(io::ErrorKind::Unsupported.into());
    }
    let op = prepared.TranscodeAsync().map_err(win_error)?;
    let directory = output.parent().ok_or(io::ErrorKind::InvalidInput)?;
    wait(op.cast().map_err(win_error)?, deadline, || {
        if fs::metadata(output)?.len() > MAX_OUTPUT
            || fs2::available_space(directory)? < FREE_RESERVE
        {
            return Err(io::ErrorKind::StorageFull.into());
        }
        Ok(())
    })?;
    op.GetResults().map_err(win_error)?;
    if fs::metadata(output)?.len() > MAX_OUTPUT {
        return Err(io::ErrorKind::StorageFull.into());
    }
    Ok(())
}

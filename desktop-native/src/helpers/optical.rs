use std::{
    collections::BTreeMap,
    ffi::OsString,
    path::{Path, PathBuf},
    process::Stdio,
    sync::LazyLock,
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, BufReader},
    process::Command,
    sync::watch,
};

use super::Helper;

pub async fn dispatch(args: &[&str]) -> Option<Result<()>> {
    Some(match args {
        ["drives"] => drives().await,
        ["inspect", path] => inspect(Path::new(&drive_root(path))).map(|kind| println!("{kind}")),
        ["play", kind, source] => play(kind, Path::new(&drive_root(source))).await,
        ["disc-info", drive] => disc_info(drive).await,
        ["rip-cd", drive, output] => rip_cd(drive, Path::new(output)).await,
        ["rip-video", drive, output, titles @ ..] if !titles.is_empty() => {
            rip_video(drive, Path::new(output), titles).await
        }
        _ => return None,
    })
}

async fn drives() -> Result<()> {
    println!("{}", serde_json::to_string(&drive_letters().await?)?);
    Ok(())
}

async fn drive_letters() -> Result<Vec<String>> {
    #[cfg(windows)]
    {
        let lines = RipControl::default().run(Path::new("powershell.exe"), &[
            "-NoProfile", "-NonInteractive", "-Command",
            "(Get-CimInstance Win32_CDROMDrive | Select-Object -ExpandProperty Drive) -join ','",
        ], None, true).await?;
        Ok(lines
            .join("")
            .split(',')
            .map(str::trim)
            .filter(
                |drive| matches!(drive.as_bytes(), [letter, b':'] if letter.is_ascii_alphabetic()),
            )
            .map(str::to_owned)
            .collect())
    }
    #[cfg(not(windows))]
    {
        Ok(Vec::new())
    }
}

#[derive(Serialize)]
pub struct DiscSource {
    pub drive: String,
    pub kind: &'static str,
}

pub async fn disc_sources() -> Result<Vec<DiscSource>> {
    let mut sources = scan_drives(drive_letters().await?).await?;
    sources.retain(|source| matches!(source.kind, "audio" | "dvd" | "bluray"));
    Ok(sources)
}

async fn scan_drives(drives: Vec<String>) -> Result<Vec<DiscSource>> {
    Ok(tokio::task::spawn_blocking(move || {
        drives
            .into_iter()
            .filter_map(|drive| {
                let kind = inspect(Path::new(&drive_root(&drive))).ok()?;
                (kind != "empty").then_some(DiscSource { drive, kind })
            })
            .collect()
    })
    .await?)
}

fn inserted_discs(
    previous: &mut BTreeMap<String, &'static str>,
    observed: Vec<DiscSource>,
) -> Vec<DiscSource> {
    let current = observed
        .iter()
        .map(|disc| (disc.drive.clone(), disc.kind))
        .collect();
    let inserted = observed
        .into_iter()
        .filter(|disc| previous.get(&disc.drive) != Some(&disc.kind))
        .collect();
    *previous = current;
    inserted
}

pub async fn watch_discs(notify: impl Fn(DiscSource)) -> Result<()> {
    let drives = drive_letters().await?;
    if drives.is_empty() {
        return Ok(());
    }
    let mut previous = BTreeMap::new();
    loop {
        for disc in inserted_discs(&mut previous, scan_drives(drives.clone()).await?) {
            notify(disc);
        }
        tokio::time::sleep(Duration::from_millis(2500)).await;
    }
}

fn classify(entries: impl IntoIterator<Item = String>) -> &'static str {
    let entries: Vec<_> = entries
        .into_iter()
        .map(|name| name.to_ascii_uppercase())
        .collect();
    if entries.iter().any(|name| name == "BDMV") {
        "bluray"
    } else if entries.iter().any(|name| name == "VIDEO_TS") {
        "dvd"
    } else if entries.iter().any(|name| name.ends_with(".CDA")) {
        "audio"
    } else if entries.is_empty() {
        "empty"
    } else {
        "data"
    }
}

fn drive_root(value: &str) -> String {
    match value.as_bytes() {
        [letter, b':'] if letter.is_ascii_alphabetic() => format!("{value}\\"),
        _ => value.to_owned(),
    }
}

fn inspect(path: &Path) -> Result<&'static str> {
    let dir = std::fs::read_dir(path).context("Could not read the disc or folder")?;
    let names = dir
        .map(|entry| entry.map(|e| e.file_name().to_string_lossy().into_owned()))
        .collect::<std::io::Result<Vec<_>>>()?;
    Ok(classify(names))
}

fn video_source(path: &Path) -> Result<(&'static str, &Path)> {
    let expected = path.file_name().and_then(|name| {
        if name.eq_ignore_ascii_case("VIDEO_TS") {
            Some("dvd")
        } else if name.eq_ignore_ascii_case("BDMV") {
            Some("bluray")
        } else {
            None
        }
    });
    if let (Some(expected), Some(parent)) = (expected, path.parent())
        && inspect(parent)? == expected
    {
        return Ok((expected, parent));
    }
    match inspect(path)? {
        kind @ ("dvd" | "bluray") => Ok((kind, path)),
        _ => bail!("Choose a DVD or Blu-ray disc or its folder."),
    }
}

pub async fn play_folder(path: PathBuf) -> Result<()> {
    let (kind, source) = tokio::task::spawn_blocking(move || {
        video_source(&path).map(|(kind, source)| (kind, source.to_owned()))
    })
    .await??;
    play(kind, &source).await
}

async fn play(kind: &str, source: &Path) -> Result<()> {
    let (option, target) = match kind {
        "dvd" => ("--dvd-device=", "dvdnav://"),
        "bluray" => ("--bluray-device=", "bd://"),
        _ => bail!("choose dvd or bluray"),
    };
    let mut device = OsString::from(option);
    device.push(source);
    let mut player = Command::new(Helper::Mpv.path()?)
        .args(["--force-window=yes", "--title=Nerdflix"])
        .arg(device)
        .arg(target)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let status = tokio::select! {
        result = player.wait() => result?,
        result = tokio::signal::ctrl_c() => {
            result?;
            player.kill().await.context("stop disc player")?;
            bail!("cancelled");
        }
    };
    ensure!(status.success(), "mpv did not open the disc");
    Ok(())
}

type Progress<'a> = &'a (dyn Fn(f32) + Sync);

async fn output_lines(
    pipe: impl AsyncRead + Unpin,
    collect: bool,
    report: Option<Progress<'_>>,
) -> std::io::Result<Vec<String>> {
    let mut lines = Vec::new();
    let mut reader = BufReader::new(pipe).lines();
    while let Some(line) = reader.next_line().await? {
        if collect {
            lines.push(line);
        } else if let Some(progress) = progress(&line) {
            if let Some(report) = report {
                report(progress);
            } else {
                eprintln!("Ripping {progress:.1}%");
            }
        } else if !line.is_empty() {
            if lines.len() >= 30 {
                lines.remove(0);
            }
            lines.push(line);
        }
    }
    Ok(lines)
}

#[derive(Clone, Copy, Default)]
struct RipControl<'a> {
    cancel: Option<&'a watch::Receiver<bool>>,
    percent: Option<Progress<'a>>,
}

async fn requested_stop(stop: &watch::Receiver<bool>) {
    let _ = stop.clone().wait_for(|cancelled| *cancelled).await;
}

impl RipControl<'_> {
    async fn run(
        self,
        exe: &Path,
        args: &[&str],
        cwd: Option<&Path>,
        collect: bool,
    ) -> Result<Vec<String>> {
        run_until(
            exe,
            args,
            cwd,
            collect,
            async {
                match self.cancel {
                    Some(stop) => {
                        requested_stop(stop).await;
                        Ok(())
                    }
                    None => tokio::signal::ctrl_c().await,
                }
            },
            self.percent,
        )
        .await
    }
}

async fn run_until(
    exe: &Path,
    args: &[&str],
    cwd: Option<&Path>,
    collect: bool,
    interrupted: impl Future<Output = std::io::Result<()>>,
    report: Option<Progress<'_>>,
) -> Result<Vec<String>> {
    let mut command = Command::new(exe);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    let mut child = command.spawn().context("start optical helper")?;
    let stdout = output_lines(
        child.stdout.take().context("read helper stdout")?,
        collect,
        report,
    );
    let stderr = output_lines(
        child.stderr.take().context("read helper stderr")?,
        collect,
        report,
    );
    let finish = async {
        let output = async { tokio::try_join!(stdout, stderr, child.wait()) };
        // Rips can take hours. Only the short inspection operations have a deadline.
        if collect {
            Ok(tokio::time::timeout(Duration::from_secs(90), output)
                .await
                .context("optical helper timed out")??)
        } else {
            Ok(output.await?)
        }
    };
    let result = tokio::select! {
        result = finish => result,
        result = interrupted => result.context("listen for cancellation").and_then(|()| Err(anyhow::anyhow!("cancelled"))),
    };
    let (mut out, errors, status) = match result {
        Ok(output) => output,
        Err(error) => {
            // Wait for termination before the caller removes its staging directory.
            child.kill().await.context("stop optical helper")?;
            return Err(error);
        }
    };
    out.extend(errors);
    if !status.success() {
        let details = out
            .iter()
            .rev()
            .find(|line| !line.trim().is_empty())
            .map(String::as_str)
            .unwrap_or("no helper output");
        bail!("Optical helper failed: {details}");
    }
    Ok(out)
}

fn fields(input: &str) -> Option<(&str, Vec<&str>)> {
    static FIELD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?:"((?:[^"\\]|\\.)*)"|([^,]*))(?:,|$)"#).unwrap());
    let (code, input) = input.split_once(':')?;
    let mut fields = Vec::new();
    for value in FIELD.captures_iter(input) {
        fields.push(value.get(1).or_else(|| value.get(2))?.as_str());
        if value.get(0)?.end() == input.len() {
            break;
        }
    }
    Some((code, fields))
}

fn progress(line: &str) -> Option<f32> {
    if let Some(line) = line.strip_prefix("PRGV:") {
        let mut values = line.split(',').skip(1);
        let total: f32 = values.next()?.parse().ok()?;
        let max: f32 = values.next()?.parse().ok()?;
        return (max > 0.0).then(|| (total / max * 100.0).min(100.0));
    }
    static PERCENT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"([0-9]{1,3}(?:\.[0-9]+)?)\s*%").unwrap());
    Some(
        PERCENT
            .captures(line)?
            .get(1)?
            .as_str()
            .parse::<f32>()
            .ok()?
            .min(100.0),
    )
}

#[derive(Default, Serialize)]
struct Title {
    id: u32,
    secs: u32,
    bytes: u64,
}

#[derive(Serialize)]
pub struct Disc {
    name: String,
    index: u32,
    titles: Vec<Title>,
}

fn drive_match<'a>(lines: &'a [String], drive: &str) -> Option<(u32, &'a str)> {
    lines
        .iter()
        .filter_map(|line| fields(line))
        .find_map(|(code, values)| {
            if code != "DRV"
                || *values.get(1)? != "2"
                || !values
                    .get(6)?
                    .trim_end_matches(['\\', '/'])
                    .eq_ignore_ascii_case(drive.trim_end_matches(['\\', '/']))
            {
                return None;
            }
            Some((values.first()?.parse().ok()?, *values.get(5)?))
        })
}

fn title_list(lines: &[String]) -> Vec<Title> {
    let mut titles = BTreeMap::new();
    for (kind, values) in lines.iter().filter_map(|line| fields(line)) {
        let [id, property, _, value, ..] = values.as_slice() else {
            continue;
        };
        let Ok(id) = id.parse::<u32>() else { continue };
        if kind != "TINFO" {
            continue;
        }
        let title = titles.entry(id).or_insert_with(|| Title {
            id,
            ..Title::default()
        });
        if *property == "9" {
            title.secs = value
                .split(':')
                .try_fold(0_u32, |sum, part| {
                    sum.checked_mul(60)?.checked_add(part.parse().ok()?)
                })
                .unwrap_or(0);
        }
        if *property == "11" {
            title.bytes = value.parse().unwrap_or(0);
        }
    }
    titles.into_values().collect()
}

async fn read_disc(exe: &Path, drive: &str, control: RipControl<'_>) -> Result<Disc> {
    let drives = control
        .run(exe, &["-r", "info", "disc:9999"], None, true)
        .await?;
    let (index, name) =
        drive_match(&drives, drive).context("MakeMKV found no readable disc in that drive")?;
    let lines = control
        .run(exe, &["-r", "info", &format!("disc:{index}")], None, true)
        .await?;
    Ok(Disc {
        index,
        name: name.to_owned(),
        titles: title_list(&lines),
    })
}

async fn disc_info(drive: &str) -> Result<()> {
    let disc = video_titles(drive).await?;
    println!("{}", serde_json::to_string(&disc)?);
    Ok(())
}

pub async fn video_titles(drive: &str) -> Result<Disc> {
    read_disc(&Helper::Makemkv.path()?, drive, RipControl::default()).await
}

fn safe_name(value: &str) -> String {
    value.replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_")
}

fn staging_dir(output: &Path) -> Result<tempfile::TempDir> {
    tempfile::Builder::new()
        .prefix(".nerdflix-rip-")
        .tempdir_in(output)
        .context("create temporary rip directory in the output folder")
}

fn publish(files: Vec<(PathBuf, String)>, output: &Path) -> Result<()> {
    let mut published = Vec::new();
    for (source, name) in files {
        let target = output.join(name);
        if let Err(error) = std::fs::hard_link(source, &target) {
            for file in published {
                let _ = std::fs::remove_file(file);
            }
            return Err(error).context("save rip without overwriting an existing file");
        }
        published.push(target);
    }
    Ok(())
}

fn files_with_extension(path: &Path, extension: &str) -> Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(path)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_file()
            && path
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case(extension))
        {
            files.push(path);
        }
    }
    files.sort();
    Ok(files)
}

struct PreparedRip {
    _stage: tempfile::TempDir,
    files: Vec<(PathBuf, String)>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum DiscSelection {
    Audio {
        #[serde(default)]
        eject: bool,
    },
    Video {
        titles: Vec<u32>,
        name: Option<String>,
        season: u32,
        first_episode: u32,
    },
}

async fn rip_video(drive: &str, output: &Path, selected: &[&str]) -> Result<()> {
    let titles = selected
        .iter()
        .map(|s| s.parse::<u32>())
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let selection = DiscSelection::Video {
        titles,
        name: None,
        season: 1,
        first_episode: 1,
    };
    let prepared = prepare(
        drive,
        &std::fs::canonicalize(output)?,
        selection,
        RipControl::default(),
    )
    .await?;
    publish(prepared.files, output)
}

async fn rip_cd(drive: &str, output: &Path) -> Result<()> {
    let prepared = prepare(
        drive,
        &std::fs::canonicalize(output)?,
        DiscSelection::Audio { eject: false },
        RipControl::default(),
    )
    .await?;
    publish(prepared.files, output)
}

async fn prepare(
    drive: &str,
    output: &Path,
    selection: DiscSelection,
    control: RipControl<'_>,
) -> Result<PreparedRip> {
    match selection {
        DiscSelection::Audio { eject } => prepare_audio(drive, output, eject, control).await,
        DiscSelection::Video {
            titles,
            name,
            season,
            first_episode,
        } => {
            ensure!(
                season > 0 && first_episode > 0,
                "enter a positive season and first episode"
            );
            if titles.len() > 1 {
                first_episode
                    .checked_add(u32::try_from(titles.len() - 1)?)
                    .context("episode number is too large")?;
            }
            let exe = Helper::Makemkv.path()?;
            let disc = read_disc(&exe, drive, control).await?;
            ensure!(
                !titles.is_empty()
                    && titles
                        .iter()
                        .all(|id| disc.titles.iter().any(|title| title.id == *id)),
                "choose titles listed by disc-info"
            );
            let name = name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&disc.name);
            let name = safe_name(&name.replace(['_', '.'], " "));
            let name = if name.trim().is_empty() {
                "Disc"
            } else {
                name.trim()
            };
            let stage = staging_dir(output)?;
            let mut files = Vec::new();
            for (offset, id) in titles.iter().enumerate() {
                let episode = first_episode
                    .checked_add(u32::try_from(offset)?)
                    .context("episode number is too large")?;
                let part = stage.path().join(offset.to_string());
                std::fs::create_dir(&part)?;
                let target = part.to_str().context("rip directory is not UTF-8")?;
                let report = |percent| {
                    if let Some(sink) = control.percent {
                        sink((offset as f32 * 100.0 + percent) / titles.len() as f32);
                    }
                };
                let control = RipControl {
                    percent: control.percent.map(|_| &report as Progress<'_>),
                    ..control
                };
                control
                    .run(
                        &exe,
                        &[
                            "-r",
                            "--progress=-same",
                            "mkv",
                            &format!("disc:{}", disc.index),
                            &id.to_string(),
                            target,
                        ],
                        Some(&part),
                        false,
                    )
                    .await?;
                let mut video = files_with_extension(&part, "mkv")?;
                ensure!(video.len() == 1, "title {id} should produce one MKV");
                let file = if titles.len() == 1 {
                    format!("{name}.mkv")
                } else {
                    format!("{name} - S{season:02}E{episode:02}.mkv")
                };
                files.push((video.remove(0), file));
            }
            Ok(PreparedRip {
                _stage: stage,
                files,
            })
        }
    }
}

async fn prepare_audio(
    drive: &str,
    output: &Path,
    eject: bool,
    control: RipControl<'_>,
) -> Result<PreparedRip> {
    let exe = Helper::Cyanrip.path()?;
    let mut stage = staging_dir(output)?;
    let arguments = |metadata| {
        let mut args = vec!["-d", drive, "-o", "flac", "-R", metadata];
        if eject {
            args.push("-Q");
        }
        args
    };
    if let Err(error) = control
        .run(&exe, &arguments("1"), Some(stage.path()), false)
        .await
    {
        let message = error.to_string().to_lowercase();
        if !message.contains("musicbrainz") && !message.contains("metadata") {
            return Err(error);
        }
        stage = staging_dir(output)?;
        control
            .run(&exe, &arguments("0"), Some(stage.path()), false)
            .await?;
    }
    let mut albums = std::fs::read_dir(stage.path())?.collect::<std::io::Result<Vec<_>>>()?;
    albums.retain(|entry| entry.file_type().is_ok_and(|t| t.is_dir()));
    let album = albums
        .into_iter()
        .max_by_key(|entry| entry.metadata().and_then(|m| m.modified()).ok())
        .context("rip produced no album directory")?;
    let files = files_with_extension(&album.path(), "flac")?;
    ensure!(!files.is_empty(), "rip produced no FLAC tracks");
    let files = files
        .into_iter()
        .map(|path| {
            let name = safe_name(&format!(
                "{} - {}",
                album.file_name().to_string_lossy(),
                path.file_name().unwrap_or_default().to_string_lossy()
            ));
            (path, name)
        })
        .collect();
    Ok(PreparedRip {
        _stage: stage,
        files,
    })
}

pub struct DiscImport<'a> {
    pub base: &'a str,
    pub token: &'a str,
    pub library: u64,
    pub drive: &'a str,
    pub selection: DiscSelection,
}

pub async fn import_disc(
    client: &reqwest::Client,
    request: DiscImport<'_>,
    cancel: watch::Receiver<bool>,
    notify: impl Fn(&str) + Send + Sync,
) -> Result<usize> {
    use crate::transfer;
    let libraries = tokio::select! {
        result = transfer::libraries(client, request.base, request.token) => result?,
        _ = requested_stop(&cancel) => bail!("disc import cancelled"),
    };
    ensure!(
        libraries.as_array().is_some_and(|libraries| libraries
            .iter()
            .any(|item| item["id"].as_u64() == Some(request.library))),
        "Choose an available library."
    );
    notify("Reading the disc…");
    let report = |percent| notify(&format!("Reading the disc · {percent:.0}%"));
    let control = RipControl {
        cancel: Some(&cancel),
        percent: Some(&report),
    };
    let prepared = prepare(
        request.drive,
        &std::env::temp_dir(),
        request.selection,
        control,
    )
    .await?;
    let mut uploaded = 0;
    let mut failure = None;
    for (file, name) in &prepared.files {
        notify(&format!(
            "Uploading {} of {} files…",
            uploaded + 1,
            prepared.files.len()
        ));
        let result = tokio::select! {
            result = transfer::upload_as(client, request.base, request.token, request.library, file, name, |_, _| {}) => result,
            _ = requested_stop(&cancel) => Err(anyhow::anyhow!("disc import cancelled")),
        };
        if let Err(error) = result {
            failure = Some(error);
            break;
        }
        uploaded += 1;
    }
    if uploaded > 0 {
        notify("Scanning the library…");
        if let Err(error) = transfer::scan(client, request.base, request.token).await {
            if let Some(failure) = failure {
                bail!(
                    "Uploaded {uploaded} files before {failure}. The library scan also failed: {error}"
                );
            }
            bail!("Uploaded {uploaded} files, but the library scan failed: {error}");
        }
    }
    if let Some(error) = failure {
        if uploaded > 0 {
            bail!("Imported {uploaded} files before {error}");
        }
        return Err(error);
    }
    Ok(uploaded)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inserted_discs_reports_appearance_and_replacement_once() {
        let source = |kind| DiscSource {
            drive: "Q:".into(),
            kind,
        };
        let mut previous = BTreeMap::new();
        assert!(inserted_discs(&mut previous, vec![]).is_empty());
        assert_eq!(
            inserted_discs(&mut previous, vec![source("dvd")])[0].kind,
            "dvd"
        );
        assert!(inserted_discs(&mut previous, vec![source("dvd")]).is_empty());
        assert_eq!(
            inserted_discs(&mut previous, vec![source("audio")])[0].kind,
            "audio"
        );
        assert!(inserted_discs(&mut previous, vec![]).is_empty());
        assert_eq!(
            inserted_discs(&mut previous, vec![source("audio")])[0].kind,
            "audio"
        );
    }

    #[tokio::test]
    async fn cancellation_reaps_the_helper_before_staging_cleanup() -> Result<()> {
        let output = tempfile::tempdir()?;
        let stage = staging_dir(output.path())?;
        let marker = stage.path().join("ready");
        let stop = async {
            tokio::time::timeout(Duration::from_secs(15), async {
                while !marker.exists() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .map_err(std::io::Error::other)
        };
        #[cfg(windows)]
        let command: (&str, &[&str]) = (
            "powershell.exe",
            &[
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$handle = [IO.File]::Open('partial.flac', 'Create', 'ReadWrite', 'None'); [IO.File]::WriteAllText('ready', '1'); Start-Sleep -Seconds 30",
            ],
        );
        #[cfg(not(windows))]
        let command: (&str, &[&str]) = (
            "/bin/sh",
            &["-c", "touch partial.flac ready; exec sleep 30"],
        );
        let result = run_until(
            Path::new(command.0),
            command.1,
            Some(stage.path()),
            false,
            stop,
            None,
        )
        .await;
        assert_eq!(result.unwrap_err().to_string(), "cancelled");
        stage.close()?;
        assert_eq!(std::fs::read_dir(output.path())?.count(), 0);
        Ok(())
    }

    #[test]
    fn accepts_video_disc_folders_and_rejects_unrelated_paths() -> Result<()> {
        let files = tempfile::tempdir()?;
        let root = files.path().join("Fixture disc");
        let dvd = root.join("video_ts");
        std::fs::create_dir_all(&dvd)?;
        assert_eq!(video_source(&root)?, ("dvd", root.as_path()));
        assert_eq!(video_source(&dvd)?, ("dvd", root.as_path()));
        let bd = files.path().join("Blu-ray fixture").join("BDMV");
        std::fs::create_dir_all(&bd)?;
        assert_eq!(video_source(&bd)?, ("bluray", bd.parent().unwrap()));
        assert!(video_source(files.path()).is_err());
        Ok(())
    }

    #[test]
    fn parses_disc_types_quotes_titles_and_progress() {
        assert_eq!(classify(["video_ts".into(), "BDMV".into()]), "bluray");
        assert_eq!(classify(["Track01.cda".into()]), "audio");
        let drive = [r#"DRV:0,2,999,1,"BD drive","FILM, ONE","D:""#.to_owned()];
        assert_eq!(drive_match(&drive, "d:\\"), Some((0, "FILM, ONE")));
        let titles = title_list(&[
            r#"TINFO:7,9,0,"01:02:03""#.into(),
            r#"TINFO:7,11,0,"123456""#.into(),
        ]);
        assert_eq!(
            (titles[0].id, titles[0].secs, titles[0].bytes),
            (7, 3723, 123456)
        );
        assert_eq!(progress("PRGV:1,200,1000"), Some(20.0));
        assert_eq!(progress("track 02 73.5%"), Some(73.5));
    }

    #[test]
    fn failure_preserves_existing_rips_and_cleans_unpublished_files() {
        let output = tempfile::tempdir().unwrap();
        let keep = output.path().join("track 2.flac");
        std::fs::write(&keep, "existing").unwrap();
        let stage = staging_dir(output.path()).unwrap();
        let dir = stage.path().to_owned();
        let source = dir.join("track with spaces.flac");
        std::fs::write(&source, "fixture").unwrap();
        assert!(
            publish(
                vec![
                    (source.clone(), "track 1.flac".into()),
                    (source, "track 2.flac".into())
                ],
                output.path()
            )
            .is_err()
        );
        drop(stage);
        assert!(!dir.exists() && !output.path().join("track 1.flac").exists());
        assert_eq!(std::fs::read_to_string(keep).unwrap(), "existing");
    }
}

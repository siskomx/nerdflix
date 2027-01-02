//! Keeps the screen running: the window manager, the on-screen keyboard and the browser.

use std::{
    env, fs,
    io::{BufRead, BufReader},
    os::unix::process::{ExitStatusExt, parent_id},
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use crate::{
    config, control,
    run::{Result, read, run},
};

const LIB: &str = "/usr/lib/nerdflix-os";

/// Started by systemd. Some old graphics drivers crash, at once or after a while. After the first crash, draw without the
/// graphics chip until the next start instead of leaving the screen black. Without a chip, never try: that is slower too.
pub fn screen() -> Result<()> {
    let crashed = Path::new("/run/nerdflix-os-screen/crashed");
    let config = config::load();
    let chip = fs::read_dir("/sys/class/drm").into_iter().flatten().flatten().any(|entry| {
        entry.file_name().to_string_lossy().starts_with("renderD")
            // a virtual machine only pretends to have one
            && !fs::read_link(entry.path().join("device/driver")).is_ok_and(|driver| driver.to_string_lossy().contains("virtio"))
    });
    let software = !chip || crashed.exists();
    let mut command = Command::new("labwc");
    command.args([
        "-C",
        "/usr/share/nerdflix-os/labwc",
        "-S",
        "/usr/bin/nerdflix-device session",
    ]);
    command.env(
        "XKB_DEFAULT_LAYOUT",
        config["keyboard"].as_str().unwrap_or("us"),
    );
    if software {
        command
            .env("WLR_RENDERER", "pixman")
            .env("NERDFLIX_SOFTWARE", "1");
    }
    let status = command
        .status()
        .map_err(|error| format!("labwc: {error}"))?;
    if status.signal().is_some() && !software {
        eprintln!("the graphics driver crashed ({status}), using software drawing from now on");
        let _ = fs::write(crashed, "");
    }
    Ok(())
}

/// Before and after every run of the screen, as root. The login session keeps the browser and its helpers alive when labwc
/// is gone, and a second browser on the same profile would not start.
pub fn tidy() -> Result<()> {
    let all = "^(labwc|chromium|squeekboard|swayidle|monitor-sensor|nerdflix-device)$";
    let signal = |signal: &str| run("pkill", &[signal, "-u", "nerdflix-kiosk", all]).is_ok();
    signal("-TERM"); // lets the browser save cookies
    for _ in 0..30 {
        if run("pgrep", &["-u", "nerdflix-kiosk", all]).is_err() {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(100));
    }
    signal("-KILL");
    Ok(())
}

/// Started by labwc once the screen is there. When this ends, so does the screen, and systemd starts it again.
pub fn session() -> Result<()> {
    let url = env::var("NERDFLIX_URL").unwrap_or_else(|_| "http://127.0.0.1:8080".into());
    let layout = config::load()["keyboard"]
        .as_str()
        .unwrap_or("us")
        .to_owned();
    let _ = run(
        "gsettings",
        &[
            "set",
            "org.gnome.desktop.input-sources",
            "sources",
            &format!("[('xkb', '{layout}')]"),
        ],
    );
    let mut keyboard = quiet("squeekboard", &[]);
    thread::spawn(|| {
        control::restore();
        follow_sensor();
    });
    wait_for(&url);

    let mut browser = open_browser(&url)?;
    let (mut started, mut crashes) = (Instant::now(), 0);
    let (mut idle, mut minutes) = (None::<Child>, None);
    let mut partitions = String::new();
    let labwc = parent_id();
    loop {
        if parent_id() != labwc {
            return Err("labwc is gone".into());
        }
        if let Some(status) = browser.try_wait().map_err(|error| error.to_string())? {
            crashes = if started.elapsed() < Duration::from_secs(30) {
                crashes + 1
            } else {
                0
            };
            if crashes == 4 {
                return Err(format!("the browser keeps closing ({status})"));
            }
            thread::sleep(Duration::from_secs(crashes));
            browser = open_browser(&url)?;
            started = Instant::now();
        }
        if keyboard
            .as_mut()
            .is_none_or(|child| !matches!(child.try_wait(), Ok(None)))
        {
            keyboard = quiet("squeekboard", &[]);
        }
        let wanted = config::load()["idle"].as_i64();
        if wanted != minutes {
            if let Some(mut old) = idle.take() {
                let _ = old.kill();
                let _ = old.wait();
            }
            idle = wanted.filter(|minutes| *minutes > 0).and_then(watch_idle);
            minutes = wanted;
        }
        let now = fs::read_to_string("/proc/partitions").unwrap_or_default();
        if now != partitions {
            thread::sleep(Duration::from_secs(1)); // the drive's name and file system arrive a little later
            control::open_drives();
            partitions = now;
        }
        thread::sleep(Duration::from_secs(2));
    }
}

fn quiet(program: &str, args: &[&str]) -> Option<Child> {
    Command::new(program)
        .args(args)
        .env("GTK_THEME", "Adwaita:dark") // a white keyboard is blinding in a dark room
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()
}

fn wait_for(url: &str) {
    let health = format!("{url}/api/health");
    for _ in 0..120 {
        if run("curl", &["-fsS", "-m", "2", "-o", "/dev/null", &health]).is_ok() {
            return;
        }
        thread::sleep(Duration::from_millis(500));
    }
}

fn open_browser(url: &str) -> Result<Child> {
    let home = env::var("HOME").unwrap_or_else(|_| "/var/lib/nerdflix-kiosk".into());
    let profile = format!("{home}/browser");
    for name in ["SingletonLock", "SingletonCookie", "SingletonSocket"] {
        let _ = fs::remove_file(Path::new(&profile).join(name)); // left behind by a power cut
    }
    let mut command = Command::new("chromium");
    // A borderless app window, not --kiosk: a full-screen window would cover the on-screen keyboard.
    command
        .arg(format!("--app={url}/?device"))
        .arg(format!("--user-data-dir={profile}"));
    command.arg(format!("--load-extension={LIB}/extension"));
    command.args([
        "--start-maximized",
        "--ozone-platform=wayland",
        "--enable-wayland-ime",
        "--wayland-text-input-version=3",
        "--touch-events=enabled",
        "--password-store=basic",
        "--no-first-run",
        "--no-default-browser-check",
        "--hide-crash-restore-bubble",
        "--noerrdialogs",
        "--autoplay-policy=no-user-gesture-required",
        "--overscroll-history-navigation=0",
        // Let the graphics chip decode video where it can. Chromium falls back by itself where it cannot.
        "--enable-features=AcceleratedVideoDecodeLinuxGL,OverlayScrollbar",
        "--disable-features=Translate,MediaRouter,OptimizationHints",
        "--disable-background-networking",
        "--disk-cache-size=268435456",
    ]);
    if memory_mb() < 3000 {
        command.args(["--renderer-process-limit=3", "--enable-low-end-device-mode"]);
    }
    if env::var_os("NERDFLIX_SOFTWARE").is_some() {
        command.arg("--disable-gpu"); // drawing directly is far quicker than imitating a graphics chip
    }
    if let Ok(flags) = env::var("NERDFLIX_BROWSER_FLAGS") {
        command.args(flags.split_whitespace());
    }
    command
        .spawn()
        .map_err(|error| format!("chromium: {error}"))
}

fn memory_mb() -> u64 {
    let text = fs::read_to_string("/proc/meminfo").unwrap_or_default();
    text.split_whitespace()
        .nth(1)
        .and_then(|kb| kb.parse::<u64>().ok())
        .map_or(u64::MAX, |kb| kb / 1024)
}

/// Switches the screen off after a while. Playing video holds this back.
fn watch_idle(minutes: i64) -> Option<Child> {
    let (dark, sleep) = ((minutes * 60).to_string(), (minutes * 60 + 900).to_string());
    quiet(
        "swayidle",
        &[
            "-w",
            "timeout",
            &dark,
            "wlopm --off '*'",
            "resume",
            "wlopm --on '*'",
            "timeout",
            &sleep,
            "nerdflix-device idle-sleep",
        ],
    )
}

/// A quarter of an hour after the screen went dark: sleep, if that saves the battery and no music is playing.
pub fn idle_sleep() -> Result<()> {
    let playing = fs::read_dir("/proc/asound")
        .into_iter()
        .flatten()
        .flatten()
        .any(|card| {
            fs::read_dir(card.path())
                .into_iter()
                .flatten()
                .flatten()
                .any(|pcm| {
                    pcm.file_name().to_string_lossy().ends_with('p')
                        && read(pcm.path().join("sub0/status"))
                            .is_some_and(|state| state.contains("RUNNING"))
                })
        });
    if control::on_battery() && !playing {
        run("systemctl", &["suspend"])?;
    }
    Ok(())
}

/// Turns the picture with the tablet. Ends at once on a laptop without a sensor.
fn follow_sensor() {
    let has_sensor = fs::read_dir("/sys/bus/iio/devices")
        .into_iter()
        .flatten()
        .flatten()
        .any(|device| device.path().join("in_accel_x_raw").exists());
    if !has_sensor {
        return;
    }
    let Ok(mut monitor) = Command::new("monitor-sensor")
        .arg("--accel")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
    else {
        return;
    };
    let Some(output) = monitor.stdout.take() else {
        return;
    };
    for line in BufReader::new(output)
        .lines()
        .map_while(std::result::Result::ok)
    {
        if let Some(turn) = crate::parse::turned(&line)
            && config::load()["turn"] == "auto"
            && let Err(error) = control::rotate(turn)
        {
            eprintln!("could not turn the picture: {error}");
        }
    }
    let _ = monitor.wait();
}

//! Keeps the screen running: the window manager, the on-screen keyboard and the browser.

use std::{
    env,
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Write},
    os::unix::{
        net::UnixStream,
        process::{ExitStatusExt, parent_id},
    },
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use crate::{
    bridge, config, control, lock,
    run::{Result, read, run},
};

const LIB: &str = "/usr/lib/nerdflix-os";
/// Numbers written here show as a bar on the screen for a moment.
const BAR: &str = "/run/nerdflix-os-screen/bar";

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
    // Ctrl+Alt+F2 would lead to an empty text screen without a way back by touch.
    command.env("XKB_DEFAULT_OPTIONS", "srvrkeys:none");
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
    let all = "^(labwc|chromium|squeekboard|swayidle|monitor-sensor|wob|wlsunset|wl-mirror|nerdflix-device)$";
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
    // Before anything else shows. Without the lock there is no browser.
    lock::lock()?;
    let mut keyboard = quiet("squeekboard", &[]);
    let mut bar = show_bar();
    thread::spawn(|| {
        control::restore();
        follow_sensor();
    });
    wait_for(&url);

    let mut browser = open_browser(&url)?;
    let (mut started, mut crashes) = (Instant::now(), 0);
    let (mut idle, mut minutes) = (None::<Child>, None);
    let (mut partitions, mut plugs) = (String::new(), plugged());
    let (mut warm, mut warm_on) = (None::<Child>, false);
    let mut checked = Instant::now();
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
        if bar
            .as_mut()
            .is_none_or(|child| !matches!(child.try_wait(), Ok(None)))
        {
            bar = show_bar();
        }
        lock::keep();
        let config = config::load();
        if (config["warm"] == true) != warm_on {
            warm_on = !warm_on;
            if let Some(mut old) = warm.take() {
                let _ = run("kill", &[&old.id().to_string()]); // puts the colours back
                let _ = old.wait();
            }
            if warm_on {
                let evening = ["-S", "07:00", "-s", "20:00", "-t", "3600", "-d", "1800"];
                warm = quiet("wlsunset", &evening);
            }
        }
        // Better a clean end than a battery that dies while something is being written.
        if checked.elapsed() > Duration::from_secs(30) {
            checked = Instant::now();
            if control::displays().is_ok_and(|list| list.is_empty()) {
                let _ = control::arrange(); // the only screen that was on is gone
            }
            if matches!(control::battery(), Some((0..=3, false))) {
                let _ = run("systemctl", &["poweroff"]);
            }
        }
        let screens = plugged();
        if screens != plugs {
            thread::sleep(Duration::from_secs(1));
            if let Err(error) = control::arrange() {
                eprintln!("could not arrange the screens: {error}");
            }
            plugs = screens;
        }
        let wanted = config["idle"].as_i64();
        if wanted != minutes {
            if let Some(mut old) = idle.take() {
                let _ = old.kill();
                let _ = old.wait();
            }
            idle = wanted.and_then(watch_idle);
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

/// Long enough for the server on this device to start. After that, the extension's wait page says what is going on.
fn wait_for(url: &str) {
    let health = format!("{url}/api/health");
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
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
        "--force-dark-mode", // or a white page flashes before the first one is drawn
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

/// Which plugs for a screen have one in them.
fn plugged() -> Vec<(String, String)> {
    let mut all: Vec<_> = fs::read_dir("/sys/class/drm")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let state = read(entry.path().join("status"))?;
            Some((entry.file_name().to_string_lossy().into_owned(), state))
        })
        .collect();
    all.sort();
    all
}

/// Switches the screen off after a while, and locks before the device sleeps. Playing video holds the first back.
fn watch_idle(minutes: i64) -> Option<Child> {
    let (dark, sleep) = ((minutes * 60).to_string(), (minutes * 60 + 900).to_string());
    let mut args = vec!["-w", "before-sleep", "nerdflix-device lock"];
    if minutes > 0 {
        args.extend([
            "timeout",
            &dark,
            "nerdflix-device dark",
            "resume",
            "wlopm --on '*'",
            "timeout",
            &sleep,
            "nerdflix-device idle-sleep",
        ]);
    }
    quiet("swayidle", &args)
}

pub fn dark() -> Result<()> {
    lock::lock()?;
    run("wlopm", &["--off", "*"]).map(|_| ())
}

/// The bar for the volume and brightness keys. It reads numbers from a pipe that stays open as long as this runs.
fn show_bar() -> Option<Child> {
    let _ = fs::remove_file(BAR);
    run("mkfifo", &["-m", "600", BAR]).ok()?;
    let pipe = OpenOptions::new().read(true).write(true).open(BAR).ok()?;
    Command::new("wob")
        .args(["-c", "/usr/share/nerdflix-os/bar.ini"])
        .stdin(pipe)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()
}

/// A key that belongs to the device rather than to the page. labwc calls this.
pub fn key(name: &str) -> Result<()> {
    const SINK: &str = "@DEFAULT_AUDIO_SINK@";
    match name {
        "louder" => {
            run("wpctl", &["set-mute", SINK, "0"])?;
            run("wpctl", &["set-volume", "-l", "1", SINK, "5%+"])?;
        }
        "quieter" => {
            run("wpctl", &["set-volume", SINK, "5%-"])?;
        }
        "mute" => {
            run("wpctl", &["set-mute", SINK, "toggle"])?;
        }
        "brighter" => {
            run("brightnessctl", &["--class=backlight", "set", "10%+"])?;
        }
        "darker" => {
            let args = ["--class=backlight", "--min-value=1", "set", "10%-"];
            run("brightnessctl", &args)?;
        }
        "home" => {
            return UnixStream::connect(bridge::KEYS)
                .and_then(|mut keys| keys.write_all(b"home"))
                .map_err(|error| error.to_string());
        }
        other => return Err(format!("unknown key {other:?}")),
    }
    let level = if name.ends_with("er") && name.starts_with(['b', 'd']) {
        control::brightness().unwrap_or(0)
    } else {
        match crate::parse::volume(&run("wpctl", &["get-volume", SINK])?) {
            Some((level, false)) => level,
            _ => 0,
        }
    };
    let mut bar = OpenOptions::new()
        .read(true)
        .write(true)
        .open(BAR)
        .map_err(|error| error.to_string())?;
    writeln!(bar, "{level}").map_err(|error| error.to_string())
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

//! What the screen may ask of the device. Runs as the kiosk user; polkit rules in ../system allow exactly these things.

use std::{fs, path::Path, thread, time::Duration};

use serde_json::{Value, json};

use crate::{
    config, files, install, lock, parse, pin,
    run::{Result, read, run, run_until, run_with},
};

pub const ADMIN_TOKEN: &str = "/etc/nerdflix/admin_token";
pub const KIOSK_ENV: &str = "/etc/nerdflix/kiosk.env";
/// The one place where the screen leaves a word for a root job. Every job checks it again.
pub const WORD: &str = "/run/nerdflix-os-screen/word";
pub const WIDEVINE: &str = "/usr/lib/chromium/WidevineCdm/manifest.json";
// Without NAME, lsblk prints a flat list instead of partitions inside their drive.
const LSBLK: [&str; 4] = [
    "--json",
    "--bytes",
    "-o",
    "NAME,PATH,TRAN,RM,HOTPLUG,MODEL,FSTYPE,LABEL,SIZE,MOUNTPOINTS",
];

fn text<'a>(ask: &'a Value, key: &str) -> Result<&'a str> {
    let value = ask[key].as_str().unwrap_or_default();
    // Values become arguments of other programs, so none may look like an option or hide a control character.
    if value.is_empty()
        || value.starts_with('-')
        || value.len() > 200
        || value.chars().any(char::is_control)
    {
        return Err(format!("unusable {key}"));
    }
    Ok(value)
}

fn number(ask: &Value, key: &str, low: i64, high: i64) -> Result<i64> {
    ask[key]
        .as_f64()
        .map(|n| (n.round() as i64).clamp(low, high))
        .ok_or_else(|| format!("{key} must be a number"))
}

fn flag(ask: &Value, key: &str) -> Result<bool> {
    ask[key]
        .as_bool()
        .ok_or_else(|| format!("{key} must be true or false"))
}

const fn on_off(on: bool) -> &'static str {
    if on { "on" } else { "off" }
}

pub fn answer(ask: &Value) -> Result<Value> {
    let done = |_: String| Value::Null;
    let job = ask["do"].as_str().unwrap_or_default();
    // With a PIN on the device, these need it again: someone may have picked the device up while it was open.
    let back_to_own = job == "server" && ask["address"] == "";
    if ["sign-in", "sharing", "reset", "install", "server"].contains(&job) && !back_to_own {
        pin::check(ask["pin"].as_str().unwrap_or_default())?;
    }
    match job {
        "status" => Ok(status()),
        "about" => Ok(about()),
        "sign-in" => read(ADMIN_TOKEN)
            .map(Value::from)
            .ok_or_else(|| "this device shows another server".into()),
        "pin" => {
            let word = |key: &str| ask[key].as_str().unwrap_or_default();
            pin::set(word("old"), word("new")).map(|()| Value::Null)
        }
        "lock" => lock::lock().map(|()| Value::Null),
        "ready" => config::set("ready", json!(true)).map(|()| Value::Null),

        "wifi" => wifi(ask["scan"] == true),
        "wifi-power" => run("nmcli", &["radio", "wifi", on_off(flag(ask, "on")?)]).map(done),
        "wifi-join" => join(
            text(ask, "name")?,
            ask["password"].as_str().unwrap_or_default(),
            ask["hidden"] == true,
        ),
        "wifi-leave" => run("nmcli", &["connection", "down", "id", text(ask, "name")?]).map(done),
        "wifi-forget" => {
            run("nmcli", &["connection", "delete", "id", text(ask, "name")?]).map(done)
        }

        "volume" => {
            let level = format!("{}%", number(ask, "level", 0, 100)?);
            run("wpctl", &["set-mute", "@DEFAULT_AUDIO_SINK@", "0"])?;
            run("wpctl", &["set-volume", "@DEFAULT_AUDIO_SINK@", &level]).map(done)
        }
        "mute" => run(
            "wpctl",
            &[
                "set-mute",
                "@DEFAULT_AUDIO_SINK@",
                if flag(ask, "on")? { "1" } else { "0" },
            ],
        )
        .map(done),
        "outputs" => Ok(parse::outputs(&parsed(&run("pw-dump", &[])?)?).into()),
        "output" => run(
            "wpctl",
            &[
                "set-default",
                &number(ask, "id", 0, i64::from(u32::MAX))?.to_string(),
            ],
        )
        .map(done),

        // Never fully dark, or nobody could find the slider again.
        "brightness" => run(
            "brightnessctl",
            &[
                "--class=backlight",
                "set",
                &format!("{}%", number(ask, "level", 5, 100)?),
            ],
        )
        .map(done),
        "screen" => {
            let mut config = config::load();
            config["tv"] = json!(screens().is_ok_and(|all| pair(&all).is_some()));
            Ok(config)
        }
        "warm" => config::set("warm", json!(flag(ask, "on")?)).map(|()| Value::Null),
        "show" => {
            let show = text(ask, "to")?;
            if !["own", "tv", "both"].contains(&show) {
                return Err("unknown screen".into());
            }
            config::set("show", json!(show))?;
            arrange()
        }
        "idle" => config::set("idle", json!(number(ask, "minutes", 0, 240)?)).map(|()| Value::Null),
        "turn" => {
            let turn = text(ask, "to")?;
            if !["auto", "normal", "90", "180", "270"].contains(&turn) {
                return Err("unknown direction".into());
            }
            if turn != "auto" {
                rotate(turn)?;
            }
            config::set("turn", json!(turn)).map(|()| Value::Null)
        }
        "scale" => {
            let scale = ask["to"]
                .as_f64()
                .filter(|scale| (1.0..=3.0).contains(scale))
                .ok_or("unknown size")?;
            for name in displays()? {
                run(
                    "wlr-randr",
                    &["--output", &name, "--scale", &scale.to_string()],
                )?;
            }
            config::set("scale", json!(scale)).map(|()| Value::Null)
        }

        "bluetooth" => bluetooth(ask["scan"] == true),
        "bluetooth-power" => {
            let on = flag(ask, "on")?;
            let _ = run(
                "rfkill",
                &[if on { "unblock" } else { "block" }, "bluetooth"],
            );
            run("bluetoothctl", &["power", on_off(on)]).map(done)
        }
        "bluetooth-join" => {
            let address = address(ask)?;
            // Already paired is fine, so only the connection decides.
            let _ = run_with(
                "bluetoothctl",
                &["--timeout", "25", "pair", address],
                "yes\n",
                Duration::from_secs(30),
            );
            let _ = run("bluetoothctl", &["trust", address]);
            run_with(
                "bluetoothctl",
                &["--timeout", "20", "connect", address],
                "",
                Duration::from_secs(25),
            )
            .map(done)
        }
        "bluetooth-leave" => run("bluetoothctl", &["disconnect", address(ask)?]).map(done),
        "bluetooth-forget" => run("bluetoothctl", &["remove", address(ask)?]).map(done),

        "drives" => drives().map(Value::from),
        "eject" => eject(text(ask, "device")?),
        "files" => files::list(ask["path"].as_str().unwrap_or_default()),
        "space" => Ok(files::space()),
        "copy" => files::copy(text(ask, "from")?, text(ask, "to")?).map(|()| Value::Null),
        "copying" => Ok(files::copying()),
        "copy-stop" => {
            files::stop();
            Ok(Value::Null)
        }
        "delete" => files::delete(text(ask, "path")?).map(|()| Value::Null),

        "clock" => {
            let zone = run("timedatectl", &["show", "--property=Timezone", "--value"])?;
            let zones = run("timedatectl", &["list-timezones"])?;
            Ok(json!({ "zone": zone.trim(), "zones": zones.lines().collect::<Vec<_>>() }))
        }
        "zone" => run(
            "timedatectl",
            &["--no-ask-password", "set-timezone", text(ask, "to")?],
        )
        .map(done),
        "keyboards" => Ok(json!({ "now": config::load()["keyboard"], "all": keyboards() })),
        "keyboard" => {
            let layout = text(ask, "to")?;
            if !keyboards().iter().any(|entry| entry[0] == layout) {
                return Err("unknown keyboard".into());
            }
            config::set("keyboard", json!(layout))?;
            admin("restart-screen")
        }

        "sleep" => run("systemctl", &["suspend"]).map(done),
        "restart" => run("systemctl", &["reboot"]).map(done),
        "off" => run("systemctl", &["poweroff"]).map(done),

        "sharing" => admin(if flag(ask, "on")? {
            "share-on"
        } else {
            "share-off"
        }),
        "streaming" => admin(if flag(ask, "on")? {
            "streaming-on"
        } else {
            "streaming-off"
        }),
        "update-check" => admin("update-check").map(|_| update()),
        "update" => admin("update"),
        "reset" => admin(if ask["films"] == true {
            "reset-all"
        } else {
            "reset"
        }),
        "report" => report(),
        "server" => tell_admin("server", ask["address"].as_str().unwrap_or_default()),
        "install-choices" => install::choices(),
        "install" => tell_admin("install", text(ask, "disk")?),
        "install-state" => Ok(read(install::STATE)
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(json!({}))),
        other => Err(format!("unknown request {other:?}")),
    }
}

/// Work that needs root is a fixed list of systemd units, so nothing typed on the screen ever reaches a root program.
pub fn admin(job: &str) -> Result<Value> {
    let unit = format!("nerdflix-admin@{job}.service");
    // Copying a system to an old hard disk takes long.
    let limit = Duration::from_secs(if job == "install" { 4 * 3600 } else { 900 });
    match run_with(
        "systemctl",
        &["--no-ask-password", "start", &unit],
        "",
        limit,
    ) {
        Ok(_) => Ok(Value::Null),
        Err(error) => Err(read("/run/nerdflix-os/error").unwrap_or(error)),
    }
}

fn tell_admin(job: &str, word: &str) -> Result<Value> {
    if word.len() > 200 || word.chars().any(char::is_control) {
        return Err("That cannot be used.".into());
    }
    fs::write(WORD, word).map_err(|error| error.to_string())?;
    admin(job)
}

/// Puts what went on since the start into a file on the USB drive, for whoever helps.
fn report() -> Result<Value> {
    let drive = drives()?
        .iter()
        .find_map(|drive| drive["folder"].as_str().map(str::to_owned))
        .ok_or("Plug in a USB drive first.")?;
    admin("report")?;
    let day = run("date", &["+%Y-%m-%d-%H%M"])?;
    let name = format!("nerdflix-report-{}.txt", day.trim());
    fs::copy("/run/nerdflix-os/report.txt", Path::new(&drive).join(&name))
        .and_then(|_| fs::File::open(Path::new(&drive).join(&name))?.sync_all())
        .map_err(|error| format!("Could not write to the drive: {error}"))?;
    Ok(name.into())
}

fn parsed(text: &str) -> Result<Value> {
    serde_json::from_str(text).map_err(|error| error.to_string())
}

fn status() -> Value {
    let sound = run("wpctl", &["get-volume", "@DEFAULT_AUDIO_SINK@"])
        .ok()
        .and_then(|text| parse::volume(&text));
    let wired = run("nmcli", &["-t", "-f", "TYPE,STATE,CONNECTION", "device"]).unwrap_or_default();
    let link = |kind: &str| {
        wired
            .lines()
            .map(parse::terse)
            .find(|f| f.len() == 3 && f[0] == kind && f[1].starts_with("connected"))
            .map(|f| f[2].clone())
    };
    let (battery, charging) = battery().unzip();
    json!({
        "battery": battery, "charging": charging,
        "wifi": link("wifi"), "cable": link("ethernet").is_some(),
        "volume": sound.map(|(level, _)| level), "muted": sound.map(|(_, muted)| muted),
        "brightness": brightness(),
        "drives": drives().unwrap_or_default().iter().filter(|drive| !drive["folder"].is_null()).count(),
        "update": update()["version"],
        "portal": link("wifi").is_some() && run("nmcli", &["networking", "connectivity"]).is_ok_and(|text| text.trim() == "portal"),
        "pin": pin::is_set(),
    })
}

/// A new kernel or browser only counts after a restart.
fn restart_needed() -> bool {
    Path::new("/run/reboot-required").exists()
        || run("pgrep", &["-o", "-x", "chromium"]).is_ok_and(|id| {
            fs::read_link(format!("/proc/{}/exe", id.trim()))
                .is_ok_and(|file| file.to_string_lossy().ends_with("(deleted)"))
        })
}

pub fn battery() -> Option<(i64, bool)> {
    let supply = fs::read_dir("/sys/class/power_supply")
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .find(|path| {
            // Mice and pens report batteries too. "scope" is only set for those.
            read(path.join("type")).as_deref() == Some("Battery")
                && read(path.join("scope")).as_deref() != Some("Device")
        })?;
    let level = read(supply.join("capacity"))?.parse().ok()?;
    Some((
        level,
        read(supply.join("status")).is_some_and(|state| state != "Discharging"),
    ))
}

pub fn on_battery() -> bool {
    battery().is_some_and(|(_, charging)| !charging)
}

pub fn brightness() -> Option<i64> {
    let light = fs::read_dir("/sys/class/backlight")
        .ok()?
        .flatten()
        .next()?
        .path();
    let value = |name: &str| read(light.join(name))?.parse::<f64>().ok();
    Some((value("brightness")? / value("max_brightness")? * 100.0).round() as i64)
}

fn about() -> Value {
    let field = |file: &str, key: &str| {
        let text = fs::read_to_string(file).unwrap_or_default();
        text.lines().find_map(|line| {
            line.strip_prefix(key)?
                .split_once([':', '='])
                .map(|(_, v)| v.trim().trim_matches('"').to_owned())
        })
    };
    let model = ["sys_vendor", "product_name"]
        .iter()
        .filter_map(|name| read(format!("/sys/class/dmi/id/{name}")))
        .collect::<Vec<_>>();
    json!({
        "version": read("/usr/share/nerdflix-os/version"),
        "base": field("/etc/os-release", "PRETTY_NAME"),
        "model": model.join(" "),
        "processor": field("/proc/cpuinfo", "model name"),
        "memory": field("/proc/meminfo", "MemTotal").and_then(|v| v.split(' ').next()?.parse::<i64>().ok()).map(|kb| kb * 1024),
        "address": run("hostname", &["-I"]).ok().and_then(|text| text.split_whitespace().next().map(str::to_owned)),
        "server": read(KIOSK_ENV).and_then(|text| text.lines().find_map(|line| line.strip_prefix("NERDFLIX_URL=").map(str::to_owned))),
        "own": Path::new(ADMIN_TOKEN).exists(),
        "sharing": fs::read_to_string("/etc/nerdflix/server.env").is_ok_and(|text| text.contains("BIND=0.0.0.0")),
        "streaming": Path::new(WIDEVINE).exists(),
        "update": update(),
        "restart": restart_needed(),
    })
}

fn update() -> Value {
    read("/var/lib/nerdflix-os/update.json")
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(json!({}))
}

fn saved_networks() -> Vec<String> {
    let list = run("nmcli", &["-t", "-f", "TYPE,NAME", "connection"]).unwrap_or_default();
    list.lines()
        .map(parse::terse)
        .filter(|f| f.len() == 2 && f[0].contains("wireless"))
        .map(|f| f[1].clone())
        .collect()
}

fn wifi(scan: bool) -> Result<Value> {
    let cards = run("nmcli", &["-t", "-f", "TYPE", "device"])?;
    if !cards.lines().any(|kind| kind == "wifi") {
        return Ok(json!({ "card": false }));
    }
    let on = run("nmcli", &["radio", "wifi"])?.trim() == "enabled";
    let list = if on {
        let fields = [
            "-t",
            "-f",
            "IN-USE,SIGNAL,SECURITY,SSID",
            "device",
            "wifi",
            "list",
            "--rescan",
            if scan { "yes" } else { "no" },
        ];
        run_with("nmcli", &fields, "", Duration::from_secs(30))?
    } else {
        String::new()
    };
    Ok(json!({ "card": true, "on": on, "networks": parse::networks(&list, &saved_networks()) }))
}

fn join(name: &str, password: &str, hidden: bool) -> Result<Value> {
    if password.len() > 128 || password.chars().any(char::is_control) {
        return Err("unusable password".into());
    }
    let known = saved_networks().iter().any(|saved| saved == name);
    let limit = Duration::from_secs(50);
    let result = if known && password.is_empty() {
        run_with(
            "nmcli",
            &["--wait", "40", "connection", "up", "id", name],
            "",
            limit,
        )
    } else {
        if known {
            let _ = run("nmcli", &["connection", "delete", "id", name]);
        }
        // --ask reads the password from standard input, so it never shows in the list of running programs.
        let args = [
            "--ask",
            "--wait",
            "40",
            "device",
            "wifi",
            "connect",
            name,
            "hidden",
            if hidden { "yes" } else { "no" },
        ];
        // Asked twice means that the first answer was wrong. Waiting longer only repeats the question.
        let asked_twice = |text: &str| {
            (text.matches("are required to access").count() > 1).then(|| "wrong password".into())
        };
        run_until("nmcli", &args, &format!("{password}\n"), limit, asked_twice)
    };
    result.map(|_| Value::Null).map_err(|error| {
        if !known {
            let _ = run("nmcli", &["connection", "delete", "id", name]); // a wrong password would otherwise be kept
        }
        if error.contains("ecrets")
            || error.contains("password")
            || error.contains("802-11-wireless-security")
        {
            "The password is not right.".into()
        } else if error.contains("No network") {
            "That network is out of reach.".into()
        } else {
            error
        }
    })
}

fn address(ask: &Value) -> Result<&str> {
    ask["address"]
        .as_str()
        .filter(|address| parse::address_ok(address))
        .ok_or_else(|| "unusable address".into())
}

fn bluetooth(scan: bool) -> Result<Value> {
    if fs::read_dir("/sys/class/bluetooth").map_or(true, |mut list| list.next().is_none()) {
        return Ok(json!({ "card": false }));
    }
    let on = run("bluetoothctl", &["show"])?.contains("Powered: yes");
    if on && scan {
        let _ = run("bluetoothctl", &["--timeout", "8", "scan", "on"]);
    }
    let list = |filter: &[&str]| {
        parse::bluetooth(&run("bluetoothctl", &[&["devices"], filter].concat()).unwrap_or_default())
    };
    let (paired, joined) = (list(&["Paired"]), list(&["Connected"]));
    let devices: Vec<Value> = list(&[])
        .into_iter()
        .map(|device| json!({ "address": device.0, "name": device.1, "paired": paired.contains(&device), "on": joined.contains(&device) }))
        .collect();
    Ok(json!({ "card": true, "on": on, "devices": devices }))
}

pub fn drives() -> Result<Vec<Value>> {
    Ok(parse::drives(&parsed(&run("lsblk", &LSBLK)?)?))
}

/// Opens every drive that was plugged in. Called by the session whenever the kernel's list changes.
pub fn open_drives() {
    for drive in drives().unwrap_or_default() {
        if let (Some(device), true) = (drive["device"].as_str(), drive["folder"].is_null())
            && let Err(error) = run(
                "udisksctl",
                &["mount", "--no-user-interaction", "-b", device],
            )
        {
            eprintln!("could not open {device}: {error}");
        }
    }
}

fn eject(device: &str) -> Result<Value> {
    let list = drives()?;
    let drive = list
        .iter()
        .find(|drive| drive["device"] == device)
        .ok_or("that drive is gone")?;
    let disk = drive["disk"].as_str().unwrap_or_default();
    for part in list
        .iter()
        .filter(|part| part["disk"] == disk && !part["folder"].is_null())
    {
        let path = part["device"].as_str().unwrap_or_default();
        run(
            "udisksctl",
            &["unmount", "--no-user-interaction", "-b", path],
        )
        .map_err(|error| {
            if error.contains("busy") {
                "The drive is in use. Stop what is playing from it first.".to_owned()
            } else {
                error
            }
        })?;
    }
    // Not every drive can switch itself off. It is safe to unplug either way.
    let _ = run(
        "udisksctl",
        &["power-off", "--no-user-interaction", "-b", disk],
    );
    Ok(Value::Null)
}

fn screens() -> Result<Vec<Value>> {
    let list = parsed(&run("wlr-randr", &["--json"])?)?;
    Ok(list.as_array().cloned().unwrap_or_default())
}

/// Names of the screens that are on.
pub fn displays() -> Result<Vec<String>> {
    Ok(screens()?
        .iter()
        .filter(|screen| screen["enabled"] == true)
        .filter_map(|screen| screen["name"].as_str().map(str::to_owned))
        .collect())
}

fn built_in(name: &str) -> bool {
    // The last one is the screen of a virtual machine.
    ["eDP", "LVDS", "DSI", "Virtual"]
        .iter()
        .any(|kind| name.starts_with(kind))
}

/// The laptop's own screen and the TV, if there are two.
fn pair(screens: &[Value]) -> Option<(String, String)> {
    let names: Vec<&str> = screens
        .iter()
        .filter_map(|screen| screen["name"].as_str())
        .collect();
    let own = names.iter().find(|name| built_in(name)).or(names.first())?;
    let tv = names.iter().find(|name| *name != own)?;
    Some(((*own).to_owned(), (*tv).to_owned()))
}

/// Shows Nerdflix on the chosen screen. Called on every change, so unplugging the TV brings the laptop's screen back.
pub fn arrange() -> Result<Value> {
    let _ = run("pkill", &["-x", "wl-mirror", "-u", "nerdflix-kiosk"]);
    let all = screens()?;
    let Some((own, tv)) = pair(&all) else {
        for name in all.iter().filter_map(|screen| screen["name"].as_str()) {
            run("wlr-randr", &["--output", name, "--on"])?;
        }
        return Ok(Value::Null);
    };
    match config::load()["show"].as_str() {
        // First on, then off: with no screen at all the browser would lose its window.
        Some("tv") => {
            run("wlr-randr", &["--output", &tv, "--on"])?;
            run("wlr-randr", &["--output", &own, "--off"])?;
        }
        show => {
            run("wlr-randr", &["--output", &own, "--on", "--pos", "0,0"])?;
            if show == Some("both") {
                run("wlr-randr", &["--output", &tv, "--on"])?;
                // Same picture on the TV. It ends by itself when the TV is unplugged.
                std::process::Command::new("wl-mirror")
                    .args(["--fullscreen-output", &tv, "--fullscreen", &own])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .spawn()
                    .map_err(|error| error.to_string())?;
            } else {
                run("wlr-randr", &["--output", &tv, "--off"])?;
            }
        }
    }
    Ok(Value::Null)
}

/// Turns the laptop's own screen. A TV on HDMI stays as it is.
pub fn rotate(turn: &str) -> Result<()> {
    let all = displays()?;
    let own = all.iter().find(|name| built_in(name)).or(all.first());
    let own = own.ok_or("no screen")?;
    run("wlr-randr", &["--output", own, "--transform", turn]).map(|_| ())
}

/// Code and name of every keyboard layout.
fn keyboards() -> Vec<Value> {
    let list = fs::read_to_string("/usr/share/X11/xkb/rules/base.lst").unwrap_or_default();
    list.lines()
        .skip_while(|line| *line != "! layout")
        .skip(1)
        .take_while(|line| !line.starts_with('!'))
        .filter_map(|line| line.trim().split_once(char::is_whitespace))
        .map(|(code, name)| json!([code, name.trim()]))
        .collect()
}

/// Puts back what was chosen last time. The screen needs a moment to appear after the session starts.
pub fn restore() {
    let config = config::load();
    for _ in 0..20 {
        if displays().is_ok_and(|list| !list.is_empty()) {
            break;
        }
        thread::sleep(Duration::from_millis(250));
    }
    if let Err(error) = arrange() {
        eprintln!("could not arrange the screens: {error}");
    }
    for (job, value) in [("turn", &config["turn"]), ("scale", &config["scale"])] {
        if *value != json!("auto") && *value != json!("normal") && *value != json!(1.0) {
            let _ = answer(&json!({ "do": job, "to": value }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_the_tv_from_the_laptop() {
        let tv_first = [json!({ "name": "HDMI-A-1" }), json!({ "name": "eDP-1" })];
        assert_eq!(pair(&tv_first), Some(("eDP-1".into(), "HDMI-A-1".into())));
        assert_eq!(pair(&tv_first[1..]), None);
        assert_eq!(pair(&[]), None);
    }
}

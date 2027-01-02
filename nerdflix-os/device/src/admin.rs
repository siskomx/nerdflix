//! The few jobs that need root. systemd starts them by name (see nerdflix-admin@.service); none takes any input.

use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::{
        fs::{OpenOptionsExt, chown, symlink},
        process::CommandExt,
    },
    path::Path,
    process::Command,
    thread,
    time::Duration,
};

use serde_json::{Value, json};

use crate::{
    control::{ADMIN_TOKEN, KIOSK_ENV, WORD},
    files, install,
    run::{Result, read, run, run_with},
};

const SERVER_ENV: &str = "/etc/nerdflix/server.env";
const STATE: &str = "/var/lib/nerdflix-os";
const CDM: &str = "/var/lib/nerdflix-os/WidevineCdm";
const CHROME: &str = "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb";
const RELEASES: &str = "https://api.github.com/repos/siskomx/nerdflix/releases/latest";

fn text<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
}

/// A code people can read aloud: no look-alike characters, 16 of 31, about 79 bits.
fn code() -> Result<String> {
    const LETTERS: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
    let mut random = File::open("/dev/urandom").map_err(text)?;
    let mut code = String::new();
    while code.len() < 19 {
        let mut byte = [0];
        random.read_exact(&mut byte).map_err(text)?;
        // 248 is the largest multiple of 31 in a byte. Skipping the rest keeps every letter equally likely.
        if byte[0] < 248 {
            if code.len() % 5 == 4 {
                code.push('-');
            }
            code.push(char::from(LETTERS[usize::from(byte[0]) % LETTERS.len()]));
        }
    }
    Ok(code)
}

/// Writes a file only root and the kiosk user can read.
fn secret(path: &str, value: &str) -> Result<()> {
    let _ = fs::remove_file(path);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o640)
        .open(path)
        .map_err(text)?;
    writeln!(file, "{value}").map_err(text)?;
    let group = run("id", &["-g", "nerdflix-kiosk"])?
        .trim()
        .parse()
        .map_err(text)?;
    chown(path, Some(0), Some(group)).map_err(text)
}

/// What the screen asked for, which a root job must check before using it.
fn word() -> Result<String> {
    use rustix::fs::{Mode, OFlags, open};
    let file = open(
        WORD,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(text)?;
    let mut word = String::new();
    File::from(file)
        .take(300)
        .read_to_string(&mut word)
        .map_err(text)?;
    let _ = fs::remove_file(WORD);
    Ok(word)
}

/// The address of a server elsewhere, when this device shows one.
fn elsewhere() -> Option<String> {
    let env = fs::read_to_string(KIOSK_ENV).ok()?;
    let line = env
        .lines()
        .find_map(|line| line.strip_prefix("NERDFLIX_URL="))?;
    Some(line.to_owned())
}

/// http://name:port without anything that has a meaning in the files it goes into.
fn address(typed: &str) -> Result<String> {
    let typed = typed.trim().trim_end_matches('/');
    let (scheme, host) = typed.split_once("://").unwrap_or(("http", typed));
    let plain = |c: char| c.is_ascii_alphanumeric() || ".-:[]".contains(c);
    if !["http", "https"].contains(&scheme) || host.is_empty() || !host.chars().all(plain) {
        return Err("That is not an address. It looks like nerdflix.local:8080.".into());
    }
    let port = if scheme == "http"
        && !host
            .trim_end_matches(|c: char| c.is_ascii_digit())
            .ends_with(':')
    {
        ":8080"
    } else {
        ""
    };
    Ok(format!("{scheme}://{host}{port}"))
}

/// Shows the library of another computer, or with nothing typed the one on this device again.
fn server() -> Result<()> {
    let typed = word()?;
    let mut lines: Vec<String> = fs::read_to_string(KIOSK_ENV)
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.starts_with("NERDFLIX_URL="))
        .map(str::to_owned)
        .collect();
    if !typed.trim().is_empty() {
        let address = address(&typed)?;
        run(
            "curl",
            &[
                "-fsS",
                "-m",
                "8",
                "-o",
                "/dev/null",
                &format!("{address}/api/health"),
            ],
        )
        .map_err(|_| format!("No Nerdflix answers at {address}."))?;
        lines.push(format!("NERDFLIX_URL={address}"));
        run("systemctl", &["stop", "nerdflix-server.service"])?;
        let _ = fs::remove_file(ADMIN_TOKEN);
    }
    fs::write(KIOSK_ENV, lines.join("\n") + "\n").map_err(text)?;
    setup()?;
    if typed.trim().is_empty() {
        run("systemctl", &["restart", "nerdflix-server.service"])?;
    }
    restart_screen()
}

/// What went on since the start, without the codes of this device.
fn report() -> Result<()> {
    let limit = Duration::from_secs(60);
    let mut all = String::new();
    for (program, args) in [
        (
            "cat",
            &["/usr/share/nerdflix-os/version", "/proc/cmdline"][..],
        ),
        ("lsblk", &["-o", "NAME,TRAN,SIZE,FSTYPE,LABEL,MODEL"]),
        ("free", &["-m"]),
        ("df", &["-h"]),
        ("systemctl", &["--failed", "--no-pager"]),
        (
            "journalctl",
            &["-b", "--no-pager", "-n", "20000", "-o", "short-iso"],
        ),
    ] {
        all += &format!("\n== {program} {}\n", args.join(" "));
        all += &run_with(program, args, "", limit).unwrap_or_else(|error| error);
    }
    if let Some(token) = read(ADMIN_TOKEN) {
        all = all.replace(&token, "(removed)");
    }
    let path = "/run/nerdflix-os/report.txt";
    secret(path, &all)
}

/// Before the server starts: gives a new device its own secrets, so one published image is safe for everyone.
pub fn setup() -> Result<()> {
    fs::create_dir_all("/etc/nerdflix").map_err(text)?;
    fs::create_dir_all(STATE).map_err(text)?;
    let other = elsewhere();
    let elsewhere = other.is_some();
    for folder in files::FOLDERS {
        let path = format!("{}/{folder}", files::ROOT);
        if !Path::new(&path).exists() {
            run(
                "install",
                &[
                    "-d", "-m", "2775", "-o", "nerdflix", "-g", "nerdflix", &path,
                ],
            )?;
        }
    }
    if !elsewhere && read(ADMIN_TOKEN).is_none() {
        secret(ADMIN_TOKEN, &code()?)?;
    }
    if let Some(token) = read(ADMIN_TOKEN) {
        let shared = fs::read_to_string(SERVER_ENV).is_ok_and(|text| text.contains("BIND=0.0.0.0"));
        let bind = if shared { "0.0.0.0" } else { "127.0.0.1" };
        secret(SERVER_ENV, &format!("ADMIN_TOKEN={token}\nBIND={bind}"))?;
    }
    let url = match other {
        Some(typed) => address(&typed)?,
        None => "http://127.0.0.1:8080".into(),
    };
    fs::write(
        "/usr/lib/nerdflix-os/extension/address.js",
        format!("const NERDFLIX = \"{url}\";\n"),
    )
    .map_err(text)?;
    // A Chromium update may replace its folder, so put the link back at every start.
    if Path::new(CDM).exists() {
        link_cdm()?;
    }
    Ok(())
}

pub fn act(job: &str) -> Result<()> {
    let _ = fs::create_dir_all("/run/nerdflix-os");
    let _ = fs::remove_file("/run/nerdflix-os/error");
    let result = match job {
        "update-check" => update_check().map(|_| ()),
        "update" => update(),
        "share-on" => share(true),
        "share-off" => share(false),
        "streaming-on" => streaming_on(),
        "streaming-off" => {
            let _ = fs::remove_file("/usr/lib/chromium/WidevineCdm");
            let _ = fs::remove_dir_all(CDM);
            restart_screen()
        }
        "restart-screen" => restart_screen(),
        "reset" => reset(false),
        "reset-all" => reset(true),
        "report" => report(),
        "server" => server(),
        "install" => word().and_then(|disk| install::install(&disk)),
        other => Err(format!("unknown job {other:?}")),
    };
    if let Err(error) = &result {
        let _ = fs::write("/run/nerdflix-os/error", error); // shown on the screen
    }
    result
}

fn restart_screen() -> Result<()> {
    run(
        "systemctl",
        &["restart", "--no-block", "nerdflix-screen.service"],
    )
    .map(|_| ())
}

fn share(on: bool) -> Result<()> {
    let token = read(ADMIN_TOKEN).ok_or("this device shows another server")?;
    secret(
        SERVER_ENV,
        &format!(
            "ADMIN_TOKEN={token}\nBIND={}",
            if on { "0.0.0.0" } else { "127.0.0.1" }
        ),
    )?;
    run("systemctl", &["restart", "nerdflix-server.service"]).map(|_| ())
}

fn download(url: &str, to: &str) -> Result<()> {
    let args = [
        "-fsSL",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--retry",
        "3",
        "--connect-timeout",
        "15",
        "-A",
        "nerdflix-os",
        "-o",
        to,
        url,
    ];
    run_with("curl", &args, "", Duration::from_secs(1800))
        .map(|_| ())
        .map_err(|_| "The download did not finish. Check the Wi-Fi.".into())
}

fn link_cdm() -> Result<()> {
    let link = "/usr/lib/chromium/WidevineCdm";
    let _ = fs::remove_file(link);
    symlink(CDM, link).map_err(text)
}

/// Netflix and other paid services need Google's Widevine module. Its licence does not let us include it, so the device
/// fetches it from Google, out of their own Chrome package.
fn streaming_on() -> Result<()> {
    let (work, package) = (format!("{STATE}/chrome"), format!("{STATE}/chrome.deb"));
    let result = (|| {
        download(CHROME, &package)?;
        let _ = fs::remove_dir_all(&work);
        run_with(
            "dpkg-deb",
            &["-x", &package, &work],
            "",
            Duration::from_secs(300),
        )?;
        let found = format!("{work}/opt/google/chrome/WidevineCdm");
        if !Path::new(&found)
            .join("_platform_specific/linux_x64/libwidevinecdm.so")
            .exists()
        {
            return Err("Google's package has changed and holds no streaming module.".into());
        }
        let _ = fs::remove_dir_all(CDM);
        fs::rename(&found, CDM).map_err(text)?;
        link_cdm()
    })();
    let _ = fs::remove_file(&package);
    let _ = fs::remove_dir_all(&work);
    result?;
    restart_screen()
}

fn newer(a: &str, b: &str) -> bool {
    run("dpkg", &["--compare-versions", a, "gt", b]).is_ok()
}

/// Looks at the newest release and remembers it when it is newer than what runs here.
fn update_check() -> Result<Value> {
    let file = format!("{STATE}/release.json");
    download(RELEASES, &file)?;
    let release: Value = serde_json::from_slice(&fs::read(&file).map_err(text)?).map_err(text)?;
    let _ = fs::remove_file(&file);
    let found = pick(
        &release,
        &read("/usr/share/nerdflix-os/version").unwrap_or_default(),
        newer,
    );
    fs::write(format!("{STATE}/update.json"), found.to_string()).map_err(text)?;
    Ok(found)
}

fn pick(release: &Value, current: &str, newer: impl Fn(&str, &str) -> bool) -> Value {
    let version = release["tag_name"]
        .as_str()
        .unwrap_or_default()
        .trim_start_matches('v');
    let asset = release["assets"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|asset| {
            asset["name"].as_str().is_some_and(|name| {
                name.starts_with("nerdflix-os_") && name.ends_with("_amd64.deb")
            })
        });
    match asset {
        Some(asset) if newer(version, current) => {
            json!({ "version": version, "url": asset["browser_download_url"], "sha256": asset["digest"] })
        }
        _ => json!({}),
    }
}

fn update() -> Result<()> {
    let found = update_check()?;
    let (Some(url), Some(digest)) = (
        found["url"].as_str(),
        found["sha256"]
            .as_str()
            .and_then(|sum| sum.strip_prefix("sha256:")),
    ) else {
        return Err("Nerdflix OS is up to date.".into());
    };
    let (new, old) = (format!("{STATE}/new.deb"), format!("{STATE}/current.deb"));
    download(url, &new)?;
    if run_with("sha256sum", &[&new], "", Duration::from_secs(120))?
        .split(' ')
        .next()
        != Some(digest)
    {
        let _ = fs::remove_file(&new);
        return Err("The download was damaged. Try again.".into());
    }
    if let Err(error) = install(&new).and_then(|()| healthy()) {
        let _ = fs::remove_file(&new);
        if Path::new(&old).exists() {
            install(&old)?;
            return Err(format!(
                "The update did not work, so the previous version is back. ({error})"
            ));
        }
        return Err(error);
    }
    fs::rename(&new, &old).map_err(text)?; // the way back from the next update
    let _ = fs::write(format!("{STATE}/update.json"), "{}");
    restart_screen()
}

fn install(package: &str) -> Result<()> {
    let limit = Duration::from_secs(1200);
    let _ = run_with("apt-get", &["update", "-q"], "", limit); // in case the new version needs another package
    let args = [
        "DEBIAN_FRONTEND=noninteractive",
        "apt-get",
        "install",
        "-qy",
        "--allow-downgrades",
        "--no-install-recommends",
        package,
    ];
    run_with("env", &args, "", limit).map(|_| ())
}

fn healthy() -> Result<()> {
    if read(ADMIN_TOKEN).is_none() {
        return Ok(()); // no server here
    }
    for _ in 0..60 {
        if run(
            "curl",
            &[
                "-fsS",
                "-m",
                "2",
                "-o",
                "/dev/null",
                "http://127.0.0.1:8080/api/health",
            ],
        )
        .is_ok()
        {
            return Ok(());
        }
        thread::sleep(Duration::from_secs(1));
    }
    Err("the server did not start".into())
}

/// Back to a new device: profiles, history, sign-ins, PIN and Wi-Fi go. Films only go when asked for, such as before
/// giving the device away.
fn reset(films: bool) -> Result<()> {
    run(
        "systemctl",
        &["stop", "nerdflix-screen.service", "nerdflix-server.service"],
    )?;
    if films {
        run("umount", &["-R", "/srv/media/Drives"])?; // or the files on a plugged in drive would go too
    }
    let media = if films {
        files::ROOT
    } else {
        "/var/cache/nerdflix"
    };
    for folder in [
        media,
        "/var/lib/bluetooth",
        "/var/lib/nerdflix",
        "/var/cache/nerdflix",
        "/var/lib/nerdflix-kiosk",
        "/etc/NetworkManager/system-connections",
    ] {
        for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
            let path = entry.path();
            let gone = if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                fs::remove_dir_all(&path)
            } else {
                fs::remove_file(&path)
            };
            gone.map_err(|error| format!("{}: {error}", path.display()))?;
        }
    }
    let _ = run("timedatectl", &["set-timezone", "Etc/UTC"]);
    for file in [ADMIN_TOKEN, SERVER_ENV] {
        let _ = fs::remove_file(file);
    }
    Err(Command::new("systemctl").arg("reboot").exec().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_readable_and_differ() {
        let (a, b) = (code().unwrap(), code().unwrap());
        assert_ne!(a, b);
        assert_eq!(a.split('-').map(str::len).collect::<Vec<_>>(), [4; 4]);
        assert!(!a.contains(['i', 'l', 'o', '0', '1']));
    }

    #[test]
    fn addresses_of_other_servers() {
        for (typed, real) in [
            ("nerdflix.local", "http://nerdflix.local:8080"),
            ("192.0.2.7:8081/", "http://192.0.2.7:8081"),
            (" https://films.example.org ", "https://films.example.org"),
        ] {
            assert_eq!(address(typed).as_deref(), Ok(real));
        }
        for bad in [
            "",
            "ftp://a",
            "a\";alert(1)//",
            "http://a b",
            "http://a/b",
            "user@host",
        ] {
            assert!(address(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn only_a_newer_release_with_our_package_counts() {
        let release = json!({ "tag_name": "v0.3.0", "assets": [
            { "name": "Nerdflix.Setup.exe", "browser_download_url": "no" },
            { "name": "nerdflix-os_0.3.0_amd64.deb", "browser_download_url": "yes", "digest": "sha256:ab" }] });
        assert_eq!(pick(&release, "0.2.15", |_, _| true)["url"], "yes");
        assert_eq!(pick(&release, "0.3.0", |_, _| false), json!({}));
        assert_eq!(
            pick(
                &json!({ "tag_name": "v9", "assets": [] }),
                "0.2.15",
                |_, _| true
            ),
            json!({})
        );
    }
}

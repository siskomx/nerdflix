pub mod optical;

use std::{collections::BTreeSet, env, net::Ipv4Addr, path::PathBuf, time::Duration};

use anyhow::Result;
use futures_util::{StreamExt, stream};
use reqwest::Client;

pub async fn dispatch(client: &Client, args: &[String]) -> Option<Result<()>> {
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        ["discover"] => Some(
            async {
                let servers = tokio::select! {
                    result = discover_servers() => result?,
                    result = tokio::signal::ctrl_c() => {
                        result?;
                        anyhow::bail!("cancelled");
                    }
                };
                println!("{}", serde_json::to_string(&servers)?);
                Ok(())
            }
            .await,
        ),
        ["discover-tuners"] => Some(
            async {
                println!(
                    "{}",
                    serde_json::to_string(&crate::tuner::discover(client).await?)?
                );
                Ok(())
            }
            .await,
        ),
        ["tools"] => Some(tools()),
        _ => optical::dispatch(&args).await,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Helper {
    Mpv,
    Ffmpeg,
    Makemkv,
    Cyanrip,
    Handbrake,
}

struct HelperSpec {
    key: &'static str,
    name: &'static str,
    files: &'static [&'static str],
    purpose: &'static str,
    package: &'static str,
}

impl Helper {
    const ALL: [Self; 5] = [
        Self::Mpv,
        Self::Ffmpeg,
        Self::Makemkv,
        Self::Cyanrip,
        Self::Handbrake,
    ];

    fn spec(self) -> HelperSpec {
        match self {
            Self::Mpv => HelperSpec {
                key: "mpv",
                name: "mpv",
                files: &["mpv"],
                purpose: "Play DVD or Blu-ray discs",
                package: "shinchiro.mpv",
            },
            Self::Ffmpeg => HelperSpec {
                key: "ffmpeg",
                name: "FFmpeg",
                files: &["ffmpeg"],
                purpose: "Transcode shared tuner streams",
                package: "Gyan.FFmpeg",
            },
            Self::Makemkv => HelperSpec {
                key: "makemkv",
                name: "MakeMKV",
                files: &["makemkvcon64", "makemkvcon"],
                purpose: "Import DVD or Blu-ray titles",
                package: "GuinpinSoft.MakeMKV",
            },
            Self::Cyanrip => HelperSpec {
                key: "cyanrip",
                name: "cyanrip",
                files: &["cyanrip"],
                purpose: "Import audio CDs as FLAC",
                package: "cyanreg.cyanrip",
            },
            Self::Handbrake => HelperSpec {
                key: "handbrake",
                name: "HandBrake CLI",
                files: &["HandBrakeCLI"],
                purpose: "Re-encode video files",
                package: "HandBrake.HandBrake.CLI",
            },
        }
    }

    pub fn name(self) -> &'static str {
        self.spec().name
    }

    pub fn package(self) -> &'static str {
        self.spec().package
    }

    pub fn installed(self) -> bool {
        find(self.spec().files, &tool_dirs()).is_some()
    }

    pub(crate) fn path(self) -> Result<PathBuf> {
        let spec = self.spec();
        find(spec.files, &tool_dirs())
            .ok_or_else(|| anyhow::anyhow!("{} is not installed or on PATH", spec.key))
    }
}

#[derive(serde::Serialize)]
pub struct HelperStatus {
    helper: Helper,
    name: &'static str,
    purpose: &'static str,
    installed: bool,
    can_install: bool,
}

pub fn helper_status(sharing: bool) -> Vec<HelperStatus> {
    let can_install = winget().is_some();
    let dirs = tool_dirs();
    Helper::ALL
        .into_iter()
        .filter(|helper| !sharing || *helper == Helper::Ffmpeg)
        .map(|helper| {
            let spec = helper.spec();
            HelperStatus {
                helper,
                name: spec.name,
                purpose: spec.purpose,
                installed: find(spec.files, &dirs).is_some(),
                can_install,
            }
        })
        .collect()
}

fn tools() -> Result<()> {
    let dirs = tool_dirs();
    let found: std::collections::BTreeMap<_, _> = Helper::ALL
        .into_iter()
        .map(|helper| {
            let spec = helper.spec();
            (spec.key, find(spec.files, &dirs))
        })
        .collect();
    println!("{}", serde_json::to_string(&found)?);
    Ok(())
}

fn winget() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let root = PathBuf::from(env::var_os("LOCALAPPDATA")?);
    let alias = root.join("Microsoft/WindowsApps/winget.exe");
    (root.is_absolute()
        && alias
            .symlink_metadata()
            .is_ok_and(|metadata| !metadata.is_dir()))
    .then_some(alias)
}

pub fn can_install_helpers() -> bool {
    winget().is_some()
}

fn install_command(executable: &std::path::Path, helper: Helper) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(executable);
    command
        .args([
            "install",
            "--id",
            helper.package(),
            "--exact",
            "--source",
            "winget",
            "--no-upgrade",
            "--silent",
            "--disable-interactivity",
            "--accept-source-agreements",
            "--accept-package-agreements",
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
}

pub async fn install_helper(helper: Helper) -> Result<()> {
    if helper.installed() {
        return Ok(());
    }
    let executable =
        winget().ok_or_else(|| anyhow::anyhow!("Windows Package Manager is unavailable."))?;
    let status = tokio::time::timeout(Duration::from_secs(600), install_command(&executable, helper).status())
        .await.map_err(|_| anyhow::anyhow!("Windows Package Manager did not finish within ten minutes. Check its progress before retrying."))??;
    anyhow::ensure!(
        status.success(),
        "Windows Package Manager could not install {} ({status}).",
        helper.name()
    );
    Ok(())
}

/// FFmpeg and FFprobe, when both are installed.
pub fn media_tools() -> Option<(PathBuf, PathBuf)> {
    let dirs = tool_dirs();
    Some((find(&["ffmpeg"], &dirs)?, find(&["ffprobe"], &dirs)?))
}

fn tool_dirs() -> Vec<PathBuf> {
    let mut dirs = env::var_os("PATH").map_or_else(Vec::new, |path| {
        env::split_paths(&path)
            .filter(|path| path.is_absolute())
            .collect()
    });
    if cfg!(windows) {
        for folder in ["ProgramFiles", "ProgramFiles(x86)"]
            .into_iter()
            .filter_map(env::var_os)
        {
            let folder = PathBuf::from(folder);
            dirs.extend(
                [
                    "MakeMKV",
                    "HandBrake",
                    "mpv",
                    "MPV Player",
                    "VideoLAN/VLC",
                    "ffmpeg/bin",
                ]
                .into_iter()
                .map(|dir| folder.join(dir)),
            );
        }
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            let local = PathBuf::from(local);
            dirs.extend(
                ["Microsoft/WinGet/Links", "Programs/mpv"]
                    .into_iter()
                    .map(|dir| local.join(dir)),
            );
        }
    }
    dirs
}

fn find(files: &[&str], dirs: &[PathBuf]) -> Option<PathBuf> {
    dirs.iter()
        .flat_map(|directory| {
            files.iter().map(move |file| {
                let path = directory.join(file);
                if cfg!(windows) {
                    path.with_extension("exe")
                } else {
                    path
                }
            })
        })
        .find(|file| file.is_file())
}

fn private_prefixes(ips: impl IntoIterator<Item = Ipv4Addr>) -> BTreeSet<[u8; 3]> {
    ips.into_iter()
        .filter(Ipv4Addr::is_private)
        .map(|ip| {
            let [a, b, c, _] = ip.octets();
            [a, b, c]
        })
        .collect()
}

fn addresses(prefixes: BTreeSet<[u8; 3]>) -> Vec<String> {
    prefixes
        .into_iter()
        .flat_map(|[a, b, c]| {
            (1..=254).flat_map(move |d| {
                [8080, 8090].map(|port| format!("http://{a}.{b}.{c}.{d}:{port}"))
            })
        })
        .collect()
}

fn discovery_client() -> Result<Client> {
    Ok(Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

pub async fn discover_servers() -> Result<Vec<String>> {
    discover_servers_on(&[]).await
}

/// `known_ports` are ports of libraries already saved on this device; they are probed on tailnet peers too.
pub async fn discover_servers_on(known_ports: &[u16]) -> Result<Vec<String>> {
    let client = discovery_client()?;
    let origins = tokio::task::spawn_blocking(nerdflix_client::mdns::browse)
        .await
        .unwrap_or_default();
    let mut found = discover(&client, origins).await;
    // mDNS does not cross Tailscale, so ask the local Tailscale for its peers and probe the usual ports.
    let peers = tokio::task::spawn_blocking(tailnet_peers)
        .await
        .unwrap_or_default();
    found.extend(discover(&client, peer_origins(&peers, &probe_ports(known_ports))).await);
    if found.is_empty() {
        let ips = if_addrs::get_if_addrs()?.into_iter().filter_map(|address| {
            if let std::net::IpAddr::V4(ip) = address.ip() {
                Some(ip)
            } else {
                None
            }
        });
        found = discover(&client, addresses(private_prefixes(ips))).await;
    }
    found.sort();
    found.dedup();
    Ok(found)
}

/// Ports to probe on tailnet peers: NERDFLIX_DISCOVERY_PORTS (comma separated) if set, the ports of
/// libraries already saved here, and the stock ports.
fn probe_ports(known: &[u16]) -> Vec<u16> {
    let mut ports: Vec<u16> = env::var("NERDFLIX_DISCOVERY_PORTS")
        .ok()
        .map(|list| {
            list.split(',')
                .filter_map(|p| p.trim().parse().ok())
                .collect()
        })
        .unwrap_or_default();
    ports.extend(known);
    ports.extend([8080, 8090]);
    ports.retain(|port| *port != 0);
    ports.sort_unstable();
    ports.dedup();
    ports.truncate(8);
    ports
}

fn peer_origins(peers: &[Ipv4Addr], ports: &[u16]) -> Vec<String> {
    peers
        .iter()
        .flat_map(|ip| ports.iter().map(move |port| format!("http://{ip}:{port}")))
        .collect()
}

/// Online peers of this device's tailnet; empty when Tailscale is not installed or not running.
fn tailnet_peers() -> Vec<Ipv4Addr> {
    let mut command = std::process::Command::new(
        ["C:\\Program Files\\Tailscale\\tailscale.exe", "tailscale"]
            .into_iter()
            .find(|path| *path == "tailscale" || std::path::Path::new(path).exists())
            .unwrap_or("tailscale"),
    );
    command.args(["status", "--json"]);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
    command
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| parse_peers(&output.stdout))
        .unwrap_or_default()
}

fn parse_peers(status: &[u8]) -> Vec<Ipv4Addr> {
    let Ok(status) = serde_json::from_slice::<serde_json::Value>(status) else {
        return Vec::new();
    };
    let mut peers: Vec<Ipv4Addr> = status["Peer"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, peer)| peer["Online"] == true)
        .flat_map(|(_, peer)| peer["TailscaleIPs"].as_array().cloned().unwrap_or_default())
        .filter_map(|ip| ip.as_str()?.parse().ok())
        .collect();
    peers.sort();
    peers.dedup();
    peers.truncate(32);
    peers
}

async fn discover(client: &Client, origins: Vec<String>) -> Vec<String> {
    let mut found = stream::iter(origins)
        .map(|base| async move {
            let response = client
                .get(format!("{base}/api/health"))
                .timeout(Duration::from_millis(1500))
                .send()
                .await
                .ok()?;
            if !response.status().is_success() {
                return None;
            }
            let body = response.json::<serde_json::Value>().await.ok()?;
            (body["ok"] == true).then_some(base)
        })
        .buffer_unordered(64)
        .filter_map(std::future::ready)
        .collect::<Vec<_>>()
        .await;
    found.sort();
    found
}

#[cfg(test)]
mod tests {
    #[test]
    fn tailnet_peers_are_the_online_ipv4_addresses_only() {
        let status = br#"{"Peer":{"a":{"Online":true,"TailscaleIPs":["192.0.2.2","2001:db8::2"]},"b":{"Online":false,"TailscaleIPs":["192.0.2.3"]}}}"#;
        assert_eq!(
            super::parse_peers(status),
            vec![Ipv4Addr::new(192, 0, 2, 2)]
        );
        assert!(super::parse_peers(b"not json").is_empty());
        assert_eq!(
            super::peer_origins(&[Ipv4Addr::new(192, 0, 2, 2)], &[8080, 8090]),
            ["http://192.0.2.2:8080", "http://192.0.2.2:8090"]
        );
    }

    use super::*;

    #[test]
    fn helper_install_uses_only_fixed_package_ids_and_the_public_source() {
        for (helper, id) in [
            (Helper::Mpv, "shinchiro.mpv"),
            (Helper::Ffmpeg, "Gyan.FFmpeg"),
            (Helper::Makemkv, "GuinpinSoft.MakeMKV"),
            (Helper::Cyanrip, "cyanreg.cyanrip"),
            (Helper::Handbrake, "HandBrake.HandBrake.CLI"),
        ] {
            let executable = std::path::Path::new("fixture-winget");
            let command = install_command(executable, helper);
            assert_eq!(command.as_std().get_program(), executable.as_os_str());
            assert_eq!(
                command.as_std().get_args().take(8).collect::<Vec<_>>(),
                [
                    "install",
                    "--id",
                    id,
                    "--exact",
                    "--source",
                    "winget",
                    "--no-upgrade",
                    "--silent"
                ]
            );
        }
        assert!(serde_json::from_str::<Helper>(r#""arbitrary-package""#).is_err());
    }

    #[test]
    fn finds_installed_helpers_in_paths_with_spaces() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("helper folder");
        std::fs::create_dir(&folder).unwrap();
        let helper = folder.join(if cfg!(windows) { "mpv.exe" } else { "mpv" });
        std::fs::write(&helper, "").unwrap();
        assert_eq!(find(&["mpv"], std::slice::from_ref(&folder)), Some(helper));
        assert!(find(&["missing"], &[folder]).is_none());
    }

    #[tokio::test]
    async fn discovery_checks_health_without_forwarding_or_sending_credentials() {
        use std::io::{BufRead, BufReader, Write};

        let serve = |response: String| {
            let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let thread = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut headers = BufReader::new(&stream);
                let mut line = String::new();
                headers.read_line(&mut line).unwrap();
                assert_eq!(line, "GET /api/health HTTP/1.1\r\n");
                loop {
                    line.clear();
                    if headers.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    assert!(!line.to_ascii_lowercase().starts_with("authorization:"));
                }
                stream.write_all(response.as_bytes()).unwrap();
            });
            (origin, thread)
        };
        let (good, good_request) = serve(
            "HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}"
                .into(),
        );
        let (other, other_request) = serve(
            "HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\n{\"ok\":false}"
                .into(),
        );
        let (redirect, redirect_request) = serve(format!(
            "HTTP/1.1 302 Found\r\nLocation: {good}/api/health\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{{\"ok\":true}}"
        ));

        let found = discover(
            &discovery_client().unwrap(),
            vec![other, redirect, good.clone()],
        )
        .await;
        assert_eq!(found, [good]);
        for request in [good_request, other_request, redirect_request] {
            request.join().unwrap();
        }
    }

    #[test]
    fn discovery_uses_private_v4_prefixes_only() {
        let ips = [
            "127.0.0.1",
            "192.168.1.1",
            "192.168.1.2",
            "172.16.8.10",
            "203.0.113.1",
        ]
        .map(|ip| ip.parse().unwrap());
        let origins = addresses(private_prefixes(ips));
        assert_eq!(origins.len(), 1016);
        assert_eq!(origins.first().unwrap(), "http://172.16.8.1:8080");
        assert_eq!(origins.last().unwrap(), "http://192.168.1.254:8090");
    }
}

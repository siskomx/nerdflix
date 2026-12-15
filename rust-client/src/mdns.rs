//! Discovery carries only a hostname and port. Callers must verify health before
//! offering an address, and must still require explicit selection and pairing.
use mdns_sd::{IfKind, IfPredicate, ServiceDaemon, ServiceEvent, ServiceInfo};
use std::{
    collections::BTreeSet,
    net::{IpAddr, SocketAddr},
    time::{Duration, Instant},
};

pub const SERVICE: &str = "_nerdflix._tcp.local.";

fn lan(ip: IpAddr) -> bool {
    matches!(ip, IpAddr::V4(v4) if v4.is_private())
}

fn label(raw: &str) -> Option<String> {
    let lower = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    let name = lower.strip_suffix(".local").unwrap_or(&lower);
    (!name.is_empty()
        && name.len() <= 63
        && !name.starts_with('-')
        && !name.ends_with('-')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
    .then(|| name.to_owned())
}

pub struct Advertisement {
    daemon: ServiceDaemon,
    fullname: String,
}

impl Drop for Advertisement {
    fn drop(&mut self) {
        if let Ok(done) = self.daemon.unregister(&self.fullname) {
            let _ = done.recv_timeout(Duration::from_millis(400));
        }
        let _ = self.daemon.shutdown();
    }
}

pub fn advertise(local: SocketAddr, raw: &str) -> Result<Advertisement, String> {
    let bind = local.ip();
    if !lan(bind) && bind != IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED) {
        return Err("requires a private IPv4 listener or 0.0.0.0".into());
    }
    let name = label(raw).ok_or("MDNS_HOST must be a single hostname label, e.g. nerdflix")?;
    let interface = IfKind::Predicate(IfPredicate::new(move |nic| {
        lan(nic.ip()) && (bind.is_unspecified() || nic.ip() == bind)
    }));
    register(&name, local.port(), interface)
}

fn register(name: &str, port: u16, interface: IfKind) -> Result<Advertisement, String> {
    let mut info = ServiceInfo::new(
        SERVICE,
        name,
        &format!("{name}.local."),
        (),
        port,
        &[("path", "/")][..],
    )
    .map_err(|e| e.to_string())?
    .enable_addr_auto();
    info.set_interfaces(vec![interface]);
    let fullname = info.get_fullname().to_owned();
    let daemon = ServiceDaemon::new().map_err(|e| e.to_string())?;
    if let Err(e) = daemon.register(info) {
        let _ = daemon.shutdown();
        return Err(e.to_string());
    }
    Ok(Advertisement { daemon, fullname })
}

/// Blocking, bounded DNS-SD lookup. No URLs or tokens are taken from TXT records.
pub fn browse() -> Vec<String> {
    let Ok(daemon) = ServiceDaemon::new() else {
        return Vec::new();
    };
    let mut found = BTreeSet::new();
    if let Ok(events) = daemon.browse(SERVICE) {
        let until = Instant::now() + Duration::from_secs(3);
        while Instant::now() < until && found.len() < 16 {
            let Ok(event) = events.recv_timeout(until.saturating_duration_since(Instant::now()))
            else {
                break;
            };
            if let ServiceEvent::ServiceResolved(service) = event {
                let port = service.get_port();
                if port == 0 {
                    continue;
                }
                for ip in service
                    .get_addresses_v4()
                    .into_iter()
                    .filter(|ip| ip.is_private())
                {
                    if found.len() < 16 {
                        found.insert(format!("http://{ip}:{port}"));
                    }
                }
            }
        }
        let _ = daemon.stop_browse(SERVICE);
    }
    let _ = daemon.shutdown();
    found.into_iter().collect()
}

/// Only the video service is relevant. RAOP-only speakers cannot load a movie.
pub struct VideoReceiver {
    pub name: String,
    pub address: std::net::SocketAddrV4,
    pub roku: bool,
}

pub fn airplay_video() -> Vec<VideoReceiver> {
    const VIDEO: &str = "_airplay._tcp.local.";
    let mut found = Vec::new();
    let Ok(daemon) = ServiceDaemon::new() else {
        return found;
    };
    if let Ok(events) = daemon.browse(VIDEO) {
        let until = Instant::now() + Duration::from_millis(2400);
        while Instant::now() < until && found.len() < 24 {
            let Ok(event) = events.recv_timeout(until.saturating_duration_since(Instant::now()))
            else {
                break;
            };
            let ServiceEvent::ServiceResolved(service) = event else {
                continue;
            };
            let port = service.get_port();
            let flags = service
                .get_property_val_str("features")
                .and_then(|s| s.split(',').next())
                .and_then(|s| u32::from_str_radix(s.trim_start_matches("0x"), 16).ok());
            if port < 1024 || !flags.is_some_and(|bits| bits & 1 != 0) {
                continue;
            }
            let name = service
                .get_fullname()
                .strip_suffix(VIDEO)
                .unwrap_or("AirPlay")
                .trim_end_matches('.')
                .replace("\\032", " ");
            let roku = ["model", "manufacturer"]
                .iter()
                .filter_map(|k| service.get_property_val_str(k))
                .chain(std::iter::once(name.as_str()))
                .any(|v| v.to_ascii_lowercase().contains("roku"));
            for ip in service
                .get_addresses_v4()
                .into_iter()
                .filter(|ip| ip.is_private())
            {
                let address = std::net::SocketAddrV4::new(ip, port);
                if !found.iter().any(|d| d.address == address) && found.len() < 24 {
                    found.push(VideoReceiver {
                        name: name.clone(),
                        address,
                        roku,
                    });
                }
            }
        }
        let _ = daemon.stop_browse(VIDEO);
    }
    let _ = daemon.shutdown();
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_listener_scope() {
        assert_eq!(label("Nerdflix.local.").as_deref(), Some("nerdflix"));
        for bad in [
            "",
            "-bad",
            "bad-",
            "nerdflix.net",
            "a b",
            "a:b",
            &"a".repeat(64),
        ] {
            assert!(label(bad).is_none());
        }
        for addr in ["127.0.0.1:8092", "[::1]:8092", "203.0.113.1:8080"] {
            assert!(advertise(addr.parse().unwrap(), "nerdflix").is_err());
        }
    }

    #[test]
    #[ignore = "requires multicast loopback"]
    fn loopback_announcement() {
        let name = format!("nerdflix-test-{}", std::process::id());
        let listen = ServiceDaemon::new().unwrap();
        let events = listen.browse(SERVICE).unwrap();
        let _guard = register(&name, 18092, IfKind::LoopbackV4).unwrap();
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            let ev = events
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap();
            if let ServiceEvent::ServiceResolved(info) = ev
                && info.get_hostname() == format!("{name}.local.")
            {
                assert_eq!(info.get_port(), 18092);
                assert!(info.get_addresses_v4().iter().all(|ip| ip.is_loopback()));
                break;
            }
        }
        listen.shutdown().unwrap();
        // A separate resolver must get an A record without seeing the DNS-SD browse.
        let resolver = ServiceDaemon::new().unwrap();
        let host = format!("{name}.local.");
        let answers = resolver.resolve_hostname(&host, Some(3500)).unwrap();
        loop {
            match answers.recv_timeout(Duration::from_secs(5)).unwrap() {
                mdns_sd::HostnameResolutionEvent::AddressesFound(h, ips) if h == host => {
                    assert!(!ips.is_empty());
                    break;
                }
                mdns_sd::HostnameResolutionEvent::SearchTimeout(_) => panic!("no A record"),
                _ => {}
            }
        }
        resolver.shutdown().unwrap();
    }
}

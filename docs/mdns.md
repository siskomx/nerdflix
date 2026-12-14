# Finding Nerdflix on the home network

Enable discovery on the computer hosting the **Rust server**. On the same local network, open `http://nerdflix.local:8080/` or use the server picker in an updated client. A browser needs the actual HTTP port unless it is 80. For example, if Unraid maps port 8090 to 8080, use `http://nerdflix.local:8090/`. The apps learn the port from DNS-SD.

The default name is `nerdflix.local`. Use a unique `MDNS_HOST` such as `nerdflix-den` for a second server. The label may contain letters, digits and interior hyphens. If another responder already uses the name, the actual advertised name may change. [RFC 6762](https://www.rfc-editor.org/rfc/rfc6762) reserves .local for link-local multicast DNS. A .net address would require separate DNS configuration.

## Native Rust server

Set these variables alongside the existing data, media and web paths before starting the server. Use the host's private LAN IPv4 address for BIND to restrict the listener to a single interface. The wildcard below makes HTTP reachable on all IPv4 interfaces. Only use it on a trusted network with appropriate firewall rules.

```text
BIND=0.0.0.0
PORT=8080
MDNS=1
MDNS_HOST=nerdflix
```

The native server advertises its bound port. Discovery is opt-in. A loopback listener cannot advertise. With a wildcard bind the publisher selects private IPv4 interfaces, including private virtual networks. Prefer a specific BIND on multi-network hosts. Disable discovery by removing MDNS or setting it to 0 and restarting.

## Linux Docker and Unraid

For a normal bridge network, keep MDNS unset inside the server. The optional helper runs on the host network and advertises the published port. It never opens a library, mounts a volume, or serves HTTP. It checks `/api/health` every five seconds and withdraws the advertisement when the endpoint fails.

**Compose** — set BIND to the host's private IPv4 address, PORT to the host port, and optionally MDNS_HOST in the same environment as the existing Rust deployment. Keep existing media and volume settings. Inspect the resolved plan before applying it.

```sh
docker compose -f docker-compose.yml -f docker-compose.rust.yml -f docker-compose.mdns.yml config --quiet
docker compose -f docker-compose.yml -f docker-compose.rust.yml -f docker-compose.mdns.yml up -d --build server mdns
```

**Unraid with a separately managed server** — use a second container from the updated Rust image. Choose Host networking, set the command after the image to `--mdns-only`, disable the image's built-in HTTP health check, and supply BIND, PORT and MDNS_HOST. Use the real host address and published port. Example with a locally built image and sample LAN settings:

```sh
docker run -d --name nerdflix-mdns --network host --restart unless-stopped \
  --read-only --cap-drop ALL --security-opt no-new-privileges --no-healthcheck \
  -e BIND=192.168.1.20 -e PORT=8090 -e MDNS_HOST=nerdflix \
  nerdflix-server-rust --mdns-only
```

The helper can also run as a native process on the machine hosting a published Docker port. On Windows or macOS, prefer that option to a Docker Desktop host-network container. The published HTTP address must already be accessible from the LAN. Never point the helper at a loopback-only preview. Stopping the helper disables these announcements without stopping the server.

## Client behavior and verification

- TV looks on the pairing screen. Use **Find again** after changing networks. Phone has **Find servers nearby** on its address screen. Both use Android NSD from `android-shared/`. Desktop uses the existing Find control. Selecting a server still requires normal sign-in or pairing.
- Clients discover `_nerdflix._tcp.local.`, then verify private IPv4 endpoints via HTTP. The picker uses resolved numeric addresses for compatibility. Rerun discovery if the server's IP changes. The TV and desktop retain the legacy search when no valid advertisement is found. Manual entry remains available.
- Discovery is a convenience, not proof of identity. Only pair with a trusted server. A browser needs operating system support for .local. Multicast can be blocked by guest Wi-Fi, client isolation, VPNs, VLANs or firewalls. Check UDP 5353 and the HTTP port on the trusted LAN. No public DNS or port forwarding is required.
- On a second device, confirm the advertised name and port, then open the health URL and pair. Stop the helper or server and check that stale results disappear. Test two servers using different labels. On Android 17 when raising target SDK to 37, handle local-network permission before discovery.
- Developer check on a machine supporting multicast loopback: `cargo test --manifest-path rust-client/Cargo.toml --locked -- --include-ignored`. This exercises DNS-SD resolution and an independent A-record lookup without publishing a library on the LAN.

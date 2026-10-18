# Direct access without a relay

Status: **implemented, being tested live** (steps 2 to 5 of the build order, plus automatic router port mapping). It is turned on in Settings > Remote > Direct access (domain + Cloudflare token); `DIRECT_HOSTNAME` / `DIRECT_CF_TOKEN` do the same for headless installs. Items we could not verify are listed in the last section.

**Set up in three steps:** put the domain in Cloudflare, create a DNS-edit token for that zone (the compose file already publishes host port 443; change `DIRECT_PUBLIC_PORT` in `.env` if it is taken), then enter the domain and token in Settings. The app keeps the DNS record on the current public IP, gets and renews the certificate, asks the router to forward the port (PCP / NAT-PMP / UPnP), and shows whether the internet has reached it.

## Goal and constraints

Phones, TVs, the desktop app and browsers reach the home server from outside the LAN **without** Cloudflare Tunnel, Tailscale or any VPN, and without a VPS or relay. The only outside parties we accept are the ones that cannot see or carry the data: a DNS host (name to IP, nothing else), a certificate authority (renewals only) and the ISP.

Non-goals, and why:

- **Clients relaying for each other / mesh / hole punching.** Needs a reachable node anyway, and that node is the server. The code would also have to exist three times (Kotlin TV, Kotlin phone, Electron).
- **A home-run authoritative DNS server.** It does not remove the DNS host: when the home IP changes, the glue or A record in the parent zone still has to be updated through an API. It adds inbound port 53 exposure and an Unraid libvirt dnsmasq conflict.
- **Shared hosting as a relay.** Idle process kills, response buffering, timeouts and media-proxying terms.
- **A loopback forwarder in every app as the default.** Any other app on the device can connect to a loopback port, and Android 10+ hides the information needed to check who is connecting.

## Assumptions

Example values; check yours.

- Server public IPv4: `203.0.113.7` (example; the real one is detected, never configured). A normal public range, not `100.64.0.0/10`, so CGNAT is unlikely. the router's WAN address is the same, so there is no second NAT and a single forward on the router is enough.
- Assume no global IPv6 on the server.
- Gateway `192.168.1.1` (a typical home router; the app guesses `x.x.x.1` of `PUBLIC_URL`, or use `DIRECT_GATEWAY`). Many routers only support manual port forwarding.
- The example domain is registered at Cloudflare and uses Cloudflare nameservers. Cloudflare's registrar FAQ says registered domains must use Cloudflare nameservers. Any domain whose DNS is hosted at Cloudflare works; the app needs a token with DNS edit on that zone.

## Architecture

One new TLS listener on a high port (for example 8443). Port 443 and 80 are avoided because ISPs sometimes block them inbound.

### Listener A: public HTTPS (core)

- TLS 1.3 only, `handshakeTimeout` of about 10 s, a cap on concurrent connections per IP, and temporary bans after repeated failed handshakes or failed auth.
- A **publicly trusted certificate** for the server's name, issued with Let's Encrypt DNS-01 (`acme-client`, using the DNS adapter below). Browsers, WebView and OkHttp then trust it with no pinning code. IP-address certificates are not used: they last 160 hours and need port 80/443 open.
- Authentication is what exists today: per-device tokens and approval. Remote pairing uses a single-use invite link (code plus name, valid about 10 minutes) that an admin approves through the existing `/api/pair/approve`.
- Proposal (open decision): the **root admin token is refused on this listener**; admin actions over the internet need an admin device. A stolen root token is the highest-value secret.
- Phase 1 runs it inside the existing server process (Fastify `serverFactory` or `routing`, to be verified). If the pre-authentication surface of Node's TLS stack worries us, move it to a small separate process that proxies to loopback.

### Listener B: mutual TLS for native apps (optional)

- A second port that requires a client certificate issued by a private CA held by the server (`requestCert: true`, `rejectUnauthorized: true`, `ca` set to the private CA only). Unauthenticated scanners fail the handshake before any HTTP.
- The gate looks up `getPeerCertificate().fingerprint256` in the devices table **on every request**, and destroys that device's sockets when it is revoked. TLS 1.3 session resumption would otherwise let a revoked certificate continue.
- Keys for certificates are generated with `node:crypto`; `node-forge` is avoided for verification (CVE-2025-12816).
- Browsers cannot use it, so it must not share the port with listener A.

### Why not mutual TLS only

Plain browsers on another PC cannot hold a client certificate, and the web UI is a first-class client. Listener A with a real certificate and device tokens serves everything; listener B only hardens the native apps.

## Finding the server (IP changes)

The server learns its own WAN address from the router first (NAT-PMP / PCP / UPnP `GetExternalIPAddress`, gateway address given explicitly, no multicast). If the router does not answer it falls back to STUN, then to a connected client reporting what it sees. It refuses to publish a private, link-local or `100.64.0.0/10` address and shows a warning in Settings instead.

### Name updater

A one-function adapter, `setA(name, ip)`, called when the address changes and re-verified hourly (TTL 60 to 300 s).

| Adapter | Notes |
|---|---|
| `cloudflare-dns` | Ships first: the domains are already there. Records are **DNS-only** (grey cloud) so no traffic passes through Cloudflare; it is a name store. Use a token scoped to one zone, DNS edit only. |
| `desec` | Free, dyndns2-style endpoint, own domains supported. Independent of Cloudflare. |
| `porkbun` | API rewrites all matching records; check the TTL floor (about 600 s). |

Cloudflare as a name store is the one place a third party stays on the critical path for a *changed* IP. It is also the only one the ladder below does not mask forever, so the choice is reversible by writing another adapter.

### Client ladder

Every client keeps an endpoint list and tries it with short staggered timeouts:

1. Last LAN address, when on the same network.
2. Last good WAN address.
3. The DNS name (Chromium/Electron hold answers about 60 s, so expect about a minute to follow a change; Android Private DNS bypasses any router override).
4. Optional: the DHT beacon (below).
5. Re-pair from the LAN, which always works.

While connected the server advertises its current endpoints (`GET /api/endpoints`) so the list stays fresh. LAN-first also covers the lack of hairpin NAT: connect to the stored LAN IP using the public name for certificate validation.

## Router and ports

- **Baseline:** one manual port forward, TCP `DIRECT_PORT` to `192.168.1.20`, plus a DHCP reservation for that address. If the router sits behind another router/modem, forward on each hop, or put the upstream device in bridge/IP passthrough.
- **Optional automatic mapping:** `port-mapper` (UPnP, NAT-PMP, PCP, gateway can be given directly) mapping one port to one IP, renewed at half the lease, removed on shutdown. Needs host or br0 networking in Docker (SSDP does not cross the bridge network); NAT-PMP/PCP to `192.168.1.1` should work from a bridge container, untested. If the router has UPnP, enable its secure mode and allow only that one mapping.
- **Outside reachability check:** only an outside observer can confirm the port is open. The server asks one connected remote client to dial its public address and echo a nonce.
- **CGNAT:** nothing in this design works. The only fix is a public (static) IPv4 or native IPv6 from the ISP.

## Threats and answers

| Threat | Answer |
|---|---|
| Internet scanning, brute force | high port, TLS 1.3, per-IP caps and bans, device tokens, optional mTLS port |
| Stolen root token | refused on the direct listener (proposal) |
| Stolen device | revoke; fingerprint check per request; sockets destroyed |
| Man in the middle | public certificate; SPKI pin as a second check in native apps |
| Spoofed address | clients validate TLS for the name, never trust an IP alone |
| Handshake flooding | short handshake timeout, per-IP connection cap |
| Certificate expiry | renew daily-check, 90 days now (64 from 2027-02-10, 45 from 2028-02-16) |

## Client changes

- **Web / phone WebView:** none for listener A beyond the endpoint ladder; the phone app already stores a server address. mTLS later: `onReceivedClientCertRequest` with an AndroidKeyStore key.
- **TV (Kotlin):** replace the single address with the endpoint list; Media3 uses OkHttp, which trusts the public certificate. mTLS later via an `OkHttpClient` with the client certificate.
- **Desktop agent:** the poll URL becomes the same ladder, with the direct address preferred. The Electron main process handles mTLS if listener B is used (`select-client-certificate` cannot supply an app-held key in current stable).

## Optional layers

Each is independent and can be skipped.

1. **Listener B (mTLS).** See above.
2. **Automatic port mapping.** See above.
3. **DHT beacon.** The server signs `{ip, port, ts}` (Ed25519, `node:crypto`) and publishes it as a BEP 44 mutable item every hour via `bittorrent-dht` 11.x (ESM-only; `seq` is the microsecond timestamp so restarts never go backwards; value must stay under 1000 bytes; items may expire after 2 hours). Clients look it up by the server's public key, which they learn at pairing. Kotlin has no client library: either read a signed record from a Pkarr HTTP relay and verify the signature locally (a relay can withhold but not forge; it is a third party) or write a read-only KRPC `get` client (estimated 500 to 1000 lines). **Measure before building clients:** publish hourly for 7 days, look it up from three networks including cellular, require at least 95% success within 10 s. In a test on 2026-10-17 two of the four common bootstrap hostnames (`router.bittorrent.com`, `router.utorrent.com`) did not answer.
4. **Knock packet (single packet authorisation).** A signed UDP packet opens the TCP port for the sender's address for a short time. Hides the port from scanners; clients must be able to send UDP (all native shells can, browsers cannot). Changing mobile egress addresses mean the client must re-knock on failure.
5. **Second name channel.** A second adapter and name so a DNS-host outage does not strand clients.

## Build order and checks

1. Add the manual forward on the router (WAN IP already confirmed equal to the public IP). *Check:* `curl -4 https://<name>:<port>/api/health` from a phone on mobile data.
2. Name updater with the `cloudflare-dns` adapter and a router/STUN IP probe. *Check:* change the record by hand, server corrects it within an hour; refuses to publish a private address.
3. Listener A with ACME DNS-01, rate limits, bans, invite-link pairing, endpoints API. *Check:* pair a phone from mobile data; browser shows a valid certificate; 100 failed handshakes from one IP get banned; root token refused.
4. Client ladders (TV, phone, desktop). *Check:* change the stored WAN IP to a wrong value; client recovers through the name; LAN works with the public IP unreachable.
5. Desktop agent on the direct address. *Check:* a large file (over 100 MB) mounts and plays with Cloudflare unreachable.
6. Optional layers, starting with the outside reachability check, then listener B.

## Open decisions

- DNS host: `cloudflare-dns` first (recommended for speed, zero new accounts) or `desec` for independence from Cloudflare from the start.
- Refuse the root admin token on the direct listener (recommended).
- Same process or a separate gate process.
- Port number.

## Unverified items to test before relying on them

- Router hairpin behaviour; whether `miniupnpd` is present and how to enable it.
- Fastify can serve a second TLS listener via `serverFactory`/`routing` without side effects.
- Android WebView honours a custom trust anchor and client certificate from AndroidKeyStore; `onReceivedSslError` must never blanket-proceed (Google Play policy).
- Docker bridge container can reach the gateway for NAT-PMP/PCP; `port-mapper` is new (about 500 downloads a month): pin the version.
- Ed25519 in Android's `Signature` (reported API 33+); BouncyCastle or lazysodium otherwise.
- DHT put/get success rates and latency; whether ISPs or mobile networks block DHT UDP.
- Let's Encrypt lifetime schedule and the `acme-client` library (last release mid-2024).
- ISP inbound blocking on the chosen port; deSEC minimum TTL.

## Sources

- Cloudflare Registrar FAQ: https://developers.cloudflare.com/registrar/faq/
- port-mapper: https://github.com/colocohen/port-mapper
- bittorrent-dht: https://registry.npmjs.org/bittorrent-dht/latest and BEP 44: https://www.bittorrent.org/beps/bep_0044.html
- Pkarr: https://github.com/pubky/pkarr
- Let's Encrypt profiles and IP certificates: https://letsencrypt.org/docs/profiles/ and https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability.html
- Android network security config: https://developer.android.com/privacy-and-security/security-config
- Node TLS: https://nodejs.org/api/tls.html
- Localhost listener risk on Android: https://localmess.github.io/

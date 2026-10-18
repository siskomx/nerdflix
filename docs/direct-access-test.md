# Testing direct access on a local Docker

Needs: a domain in Cloudflare (a spare subdomain is fine), a router that allows port forwarding (UPnP / NAT-PMP / PCP, or forward by hand), and a public IPv4 address (not carrier-grade NAT).

## 1. Cloudflare token

Cloudflare dashboard > My Profile > API Tokens > Create Token > "Edit zone DNS" template. Zone Resources: your domain only. Copy the token.

## 2. Start the server

In `.env` (copy from `.env.example`) set `MEDIA_DIR` and, for the first run, the staging switch so Let's Encrypt rate limits do not bite:

```
DIRECT_ACME_STAGING=1
```

```bash
docker compose up -d server
docker compose logs server | grep "FIRST RUN"   # admin token, shown once
```

Docker Desktop on Windows/macOS puts the container behind a VM, so UPnP/PCP may register the wrong address. If the Settings panel reports the router forward failed, forward TCP 443 to this machine by hand in the router.

## 3. Turn it on

Open `http://localhost:8080` (or your `PORT`), sign in with the admin token, Settings > Remote > Direct access. Enter the hostname (for example `media.example.com`) and the token, press Turn on.

Expected: the token is checked against Cloudflare first (a wrong token or a hostname outside the zone is rejected with a message). Then the panel shows the address, the router forward result and, after a request arrives from the internet, "reached from the internet".

## 4. Check from outside

From a phone on mobile data (Wi-Fi off), open `https://media.example.com`. With staging certificates the browser warns once; accept it for the test. Sign in with a paired device token.

Also check:
- The admin (root) token is refused there ("use an admin device").
- `GET /api/endpoints` returns the `direct` address.
- Pairing a device, then playing a video over the direct address.

## 5. Go to real certificates

Remove `DIRECT_ACME_STAGING` from `.env`, `docker compose up -d server`. The cached staging certificate is replaced automatically.

## Troubleshooting

- Router forward failed: forward TCP 443 to this machine by hand, or set `DIRECT_GATEWAY` to the router's address.
- Name does not resolve: the record is DNS-only (grey cloud) and follows your public IP; wait about a minute after turning on.
- Works on mobile data but not on home Wi-Fi: your router lacks NAT loopback. Clients fall back to the LAN address first, so this only affects browsers typed with the public name at home.
- Port 443 already in use: set `DIRECT_PUBLIC_PORT=8444` (the address then includes the port).

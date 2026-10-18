# Remote access: which option?

The app works on your home network with no setup. To reach it from outside, pick one option below (Settings > Remote shows what is in use and which address this page came through). Every option still requires a paired device token for each request; none of them replaces that.

| Option | You need | Home IP public | Router change | Devices need | Video traffic |
|---|---|---|---|---|---|
| **Tailscale** | free Tailscale account | no | none | Tailscale app on each device | direct, peer to peer when possible |
| **Direct access** | a domain on Cloudflare DNS, a Cloudflare API token | **yes** | forward TCP 443 (automatic if the router allows it) | nothing | your home upload only |
| **Pangolin tunnel** | free Pangolin Cloud account (or your own server), an org API key | no | none | nothing | home upload plus Pangolin's server; free-tier video limits unpublished |
| **Cloudflare tunnel (own domain)** | domain on Cloudflare, API token | no | none | nothing | passes through Cloudflare; its terms restrict serving mostly video |
| **Quick tunnel** | nothing | no | none | nothing | random address that changes on restart; testing only |

## How to choose

- Only you and a few devices you control: **Tailscale**. Least exposed, nothing public.
- Family or devices where installing an app is a hassle, and you are fine exposing a port: **Direct access**. Best video quality and no third party, but your home IP is public. Keep the app updated.
- Same convenience without exposing your IP: **Pangolin tunnel**. Test one video first, since the free tier's bandwidth terms are not published.
- Already run Cloudflare tunnels and accept their video terms: **Cloudflare tunnel**.
- Just trying it: **Quick tunnel**.

Do not enable direct access and Pangolin on the same hostname. Use two names (for example `media.example.com` direct and `tv.example.com` through Pangolin) if you want both.

## Set up

All of these start in **Settings > Remote** (admin only), then:

- Tailscale: [README](../README.md) (sidecar and auth key).
- Direct access: [direct-access.md](direct-access.md); test it locally with [direct-access-test.md](direct-access-test.md).
- Pangolin: [pangolin.md](pangolin.md). Paste an organization API key, the organization ID and a name (and, for your own domain, a hostname and a Cloudflare token). The key is used once and not stored.
- Cloudflare tunnel / quick tunnel: Remote tab, or `docker compose --profile public|quick up -d`.

## Settings used by the automation

| Variable | Purpose |
|---|---|
| `DIRECT_HOSTNAME`, `DIRECT_CF_TOKEN` | turn on direct access without the UI |
| `DIRECT_PUBLIC_PORT`, `DIRECT_PORT`, `DIRECT_BIND`, `DIRECT_GATEWAY`, `DIRECT_PORTMAP`, `DIRECT_ACME_STAGING` | direct access ports and options |
| `PANGOLIN_API`, `PANGOLIN_ENDPOINT` | your own Pangolin server instead of Pangolin Cloud |
| `SITE_ID`, `SITE_SECRET` | connector credentials set by hand (otherwise the app saves them when you use the Settings setup) |

## Troubleshooting

- **Docker Desktop (Windows/Mac):** every outside client appears as one private address, so the "reached from the internet" check stays unproven and per-IP limits only apply to public addresses. Test from a phone on mobile data instead.
- **Router refuses port 443:** UPnP may assign another port. Forward 443 by hand to the machine running Docker.
- **IP lookup fails:** some DNS filters block the IP echo sites; the app also asks Cloudflare by IP address.
- **Pangolin 502:** the target must be `server` port `8080` (the container port, not the published `PORT`).
- **Pangolin 404 right after setup:** it is still provisioning, or the connector uses old credentials (remove `SITE_ID`/`SITE_SECRET` from `.env` and recreate it).

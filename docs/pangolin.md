# Pangolin tunnel (alternative to direct access)

[Pangolin](https://pangolin.net) is a tunneled reverse proxy. A small site connector (`pangolin-cli`) at home opens an outbound connection to a Pangolin server, which serves your domain over HTTPS and forwards requests down the tunnel. Your home IP stays hidden and no router port is opened. Devices need nothing installed.

Trade-offs, so you can choose between this and [direct access](direct-access.md):

| | Direct access | Pangolin |
|---|---|---|
| Home IP public | yes | no |
| Router port forward | yes (443) | no |
| Traffic passes through a third party | no | yes (Pangolin terminates TLS) |
| Video bandwidth | your home upload only | your upload, plus Pangolin's server and limits |
| Cost | free | free tier: 5 users / 5 sites / 15 public resources; its terms on heavy video streaming are not published, so test one video before relying on it |

Do not turn on both for the same hostname.

## Quick setup from Settings

1. In Pangolin: Organization > API Keys > create a key that can create sites and resources. Note the organization ID.
2. In the app: Settings > Remote > Pangolin tunnel. Paste the key, the organization ID and the name you want (it becomes `name.<your provided domain>`), then **Set up automatically**. The app creates the site, the resource and the target, and turns Platform SSO off. The key is used once and not stored.
3. Start the connector once: `docker compose --profile pangolin up -d`. It picks up the credentials the app saved and restarts itself if you set up again.

Own domain: also fill in the hostname (a subdomain such as `media.example.com`, not used by direct access) and a Cloudflare API token with Zone: DNS: Edit. The app registers it in Pangolin as a CNAME domain, adds the two CNAME records Pangolin asks for in Cloudflare (DNS only), waits for Pangolin to verify them and uses it for the resource. Custom domains may count against your Pangolin plan limits.

If any step reports an error, the manual steps below always work.

## Set up by hand (free tier)

1. Sign up at [app.pangolin.net](https://app.pangolin.net) and create an organization.
2. Domain: the free tier offers provided domains (for example `yourname.tunneled.to`), so no DNS changes are needed. To use your own domain instead, add it in Pangolin and follow its DNS instructions (a different setup from direct access, and use a different name than direct access).
3. Create a **site**. Pangolin shows an ID and a secret. Copy them now.
4. In this project's `.env` set:

   ```
   SITE_ID=...
   SITE_SECRET=...
   ```

   (`PANGOLIN_ENDPOINT` defaults to `https://app.pangolin.net`; change it only for your own Pangolin.)
5. Start the tunnel agent:

   ```bash
   docker compose --profile pangolin up -d
   ```

   The site shows as online in the dashboard.
6. In the dashboard add a **public resource**: type HTTP, a provided-domain subdomain, and a target on your site with method `http`, host `server`, port `8080` (the app's container name and port on the compose network).
7. Open your domain. Sign in with a paired device token.

## Notes

- Use paired device tokens on this address. Requests arriving through a tunnel are not marked as direct, so the admin token is accepted here too; keep it for the local network and Settings.
- Turn **Platform SSO off** (resource > Authentication > Save). It is on by default. Leave Pangolin's own login off for this resource, since the apps sign in with their own tokens; turning it on would block the TV and phone apps.
- Test a video before depending on it, in case the free tier throttles bandwidth.

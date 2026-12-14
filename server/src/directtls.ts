import acme from "acme-client";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { cf } from "./cloudflare.js";
import { findZone, isPublicIPv4 } from "./direct.js";
import { noteOutside, type DirectState } from "./directmap.js";
import { createLimiter } from "./logic/ratelimit.js";

type Fetch = typeof fetch;
const RENEW_BEFORE_MS = 30 * 24 * 3600_000;

/** Certificate for `hostname` from Let's Encrypt via DNS-01 (TXT record in the Cloudflare zone, removed afterwards). Reuses the saved one until 30 days before expiry. */
export async function ensureCert(f: Fetch, token: string, hostname: string, dir: string, staging = false): Promise<{ key: string; cert: string; renewed: boolean }> {
  mkdirSync(dir, { recursive: true });
  const keyFile = join(dir, "key.pem"), certFile = join(dir, "cert.pem"), acctFile = join(dir, "account.key");
  // A cached certificate is reused only if it came from the same Let's Encrypt environment (production by default), so flipping DIRECT_ACME_STAGING needs no manual clean-up.
  const modeFile = join(dir, "mode.txt"), mode = staging ? "staging" : "production";
  if (existsSync(keyFile) && existsSync(certFile) && existsSync(modeFile) && readFileSync(modeFile, "utf8") === mode) {
    const cert = readFileSync(certFile, "utf8");
    if (new Date(new X509Certificate(cert).validTo).getTime() - Date.now() > RENEW_BEFORE_MS) return { key: readFileSync(keyFile, "utf8"), cert, renewed: false };
  }
  if (!existsSync(acctFile)) writeFileSync(acctFile, (await acme.crypto.createPrivateKey()).toString(), { mode: 0o600 });
  const client = new acme.Client({ directoryUrl: staging ? acme.directory.letsencrypt.staging : acme.directory.letsencrypt.production, accountKey: readFileSync(acctFile, "utf8") });
  const [key, csr] = await acme.crypto.createCsr({ commonName: hostname });
  const zone = await findZone(f, token, hostname);
  const records = new Map<string, string>(); // challenge token -> TXT record id
  const cert = await client.auto({
    csr, termsOfServiceAgreed: true, challengePriority: ["dns-01"],
    skipChallengeVerification: true, // the local resolver may be filtered or cache misses (router DNS); Let's Encrypt checks from outside, so just give Cloudflare a moment to publish the record
    challengeCreateFn: async (authz, challenge, keyAuth) => {
      const name = `_acme-challenge.${authz.identifier.value}`;
      for (const old of await cf(f, token, "GET", `/zones/${zone}/dns_records?type=TXT&name=${name}`)) await cf(f, token, "DELETE", `/zones/${zone}/dns_records/${old.id}`).catch(() => {}); // stale record from an interrupted run would make the create fail as a duplicate
      const r = await cf(f, token, "POST", `/zones/${zone}/dns_records`, { type: "TXT", name, content: keyAuth, ttl: 60 });
      records.set(challenge.token, r.id);
      await new Promise((ok) => setTimeout(ok, 20_000));
    },
    challengeRemoveFn: async (_authz, challenge) => {
      const id = records.get(challenge.token);
      if (id) await cf(f, token, "DELETE", `/zones/${zone}/dns_records/${id}`).catch(() => {});
    },
  });
  writeFileSync(keyFile, key.toString(), { mode: 0o600 });
  writeFileSync(certFile, cert);
  writeFileSync(modeFile, mode);
  return { key: key.toString(), cert, renewed: true };
}

const MAX_CONN_PER_IP = 40;
/** Only public sources are capped or banned: behind Docker Desktop / a proxy every client shows up as one private gateway address, and limiting that address would lock everyone out. */
const limitable = (ip: string) => isPublicIPv4(ip.replace(/^::ffff:/, ""));

/**
 * Serve the existing app (same routes, auth, limits) over public HTTPS: TLS 1.3 only, short handshake timeout, per-IP connection cap,
 * temporary ban after repeated failed handshakes. Its sockets are marked `direct`, which makes the app refuse the root admin token.
 * Without a certificate yet it retries hourly; the app keeps working on its normal port meanwhile.
 */
export function startDirectListener(app: FastifyInstance, o: { f: Fetch; token: string; hostname: string; dir: string; port: number; publicPort?: number; state?: DirectState; staging?: boolean; log?: (m: string) => void; issueCertificate?: typeof ensureCert }): () => void {
  const log = o.log ?? console.log;
  const issueCertificate = o.issueCertificate ?? ensureCert;
  let server: Server | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const failedHs = createLimiter(10, 10 * 60_000);
  const open = new Map<string, number>();

  const make = (key: string, cert: string) => {
    const s = createServer({ key, cert, minVersion: "TLSv1.3", handshakeTimeout: 10_000 }, (req, res) => {
      (req.socket as { direct?: boolean }).direct = true;
      if (o.state) noteOutside(o.state, req.socket.remoteAddress);
      app.routing(req, res);
    });
    s.on("connection", (sock) => { // raw TCP, before the handshake
      const ip = (sock as unknown as { remoteAddress?: string }).remoteAddress ?? "?";
      if (!limitable(ip)) return;
      const n = open.get(ip) ?? 0;
      if (failedHs.blocked(ip) || n >= MAX_CONN_PER_IP) return void sock.destroy();
      open.set(ip, n + 1);
      sock.on("close", () => { const m = (open.get(ip) ?? 1) - 1; if (m <= 0) open.delete(ip); else open.set(ip, m); });
    });
    s.on("tlsClientError", (_e, sock) => { const ip = (sock as unknown as { remoteAddress?: string }).remoteAddress ?? "?"; if (limitable(ip)) failedHs.hit(ip); });
    s.on("error", (e) => console.error("direct listener error:", e.message));
    s.listen(o.port, "0.0.0.0", () => log(`direct access: https://${o.hostname}${(o.publicPort ?? o.port) === 443 ? "" : ":" + (o.publicPort ?? o.port)}`));
    return s;
  };

  const tick = async () => {
    try {
      const c = await issueCertificate(o.f, o.token, o.hostname, o.dir, o.staging);
      if (stopped) return;
      if (!server) server = make(c.key, c.cert);
      else if (c.renewed) { server.setSecureContext({ key: c.key, cert: c.cert }); log("direct access: certificate renewed"); }
    } catch (e) {
      if (stopped) return;
      console.error("direct access certificate failed:", e instanceof Error ? e.message : e);
    }
    timer = setTimeout(() => void tick(), server ? 24 * 3600_000 : 3600_000).unref();
  };
  void tick();
  return () => { stopped = true; clearTimeout(timer); server?.close(); };
}

import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { join } from "node:path";
import { startNameUpdater, findZone } from "./direct.js";
import { validHostname } from "./cloudflare.js";
import { newDirectState, startPortMap, type DirectState } from "./directmap.js";
import { startDirectListener, type ensureCert } from "./directtls.js";
import { getSetting, setSetting } from "./library.js";

type Fetch = typeof fetch;

/** What app.ts needs from direct access (kept small so tests can stub it). */
export interface DirectCtl {
  /** The name and public port clients should use, or null when direct access is off. */
  config(): { hostname: string; port: number } | null;
  status(): object;
  set(hostname: string, apiToken: string): Promise<void>;
  clear(): void;
}

export interface DirectOpts {
  db: DatabaseSync; dataDir: string; f?: Fetch;
  port: number; publicPort: number; // listen port inside the container / port the internet uses
  env: { hostname?: string; token?: string; staging?: boolean; gateway?: string; portmap?: boolean; lanBase?: string };
  getApp: () => FastifyInstance; // the app exists only after buildApp; the controller is needed by it
  issueCertificate?: typeof ensureCert; // Injected by isolated settings tests.
}

/**
 * Direct access, driven from Settings (stored in the database) or, for headless installs, from DIRECT_HOSTNAME / DIRECT_CF_TOKEN.
 * Setting or clearing it starts or stops the name updater, the HTTPS listener and the router mapping at once, no restart.
 */
export function createDirectController(o: DirectOpts): DirectCtl & { start(): void; stop(): void } {
  const f = o.f ?? fetch;
  const fromEnv = !!(o.env.hostname && o.env.token);
  const cfg = () => fromEnv ? { hostname: o.env.hostname!, token: o.env.token! } : (() => {
    const hostname = getSetting(o.db, "direct_hostname"), token = getSetting(o.db, "direct_cf_token");
    return hostname && token ? { hostname, token } : null;
  })();
  let state: DirectState = newDirectState("");
  let stops: (() => void)[] = [];
  const address = (h: string) => `https://${h}${o.publicPort === 443 ? "" : ":" + o.publicPort}`;

  const stop = () => { for (const s of stops) s(); stops = []; state = newDirectState(""); };
  const start = () => {
    stop();
    const c = cfg();
    if (!c) return;
    state = newDirectState(address(c.hostname));
    stops.push(startNameUpdater(f, c.token, c.hostname));
    stops.push(startDirectListener(o.getApp(), { f, token: c.token, hostname: c.hostname, dir: join(o.dataDir, "direct"), port: o.port, publicPort: o.publicPort, staging: o.env.staging, state, issueCertificate: o.issueCertificate }));
    if (o.env.portmap !== false) {
      // The router's address: DIRECT_GATEWAY, else x.x.x.1 of PUBLIC_URL's address, else auto-detect.
      const lan = /^https?:\/\/(\d+\.\d+\.\d+)\.\d+/.exec(o.env.lanBase ?? "")?.[1];
      stops.push(startPortMap(state, { externalPort: o.publicPort, internalPort: o.publicPort, gateway: o.env.gateway || (lan ? lan + ".1" : undefined) }));
    }
  };

  return {
    start, stop,
    config: () => { const c = cfg(); return c ? { hostname: c.hostname, port: o.publicPort } : null; },
    status: () => ({ enabled: !!cfg(), hostname: cfg()?.hostname ?? "", hasToken: !!cfg(), fromEnv, ...state }),
    async set(hostname, apiToken) {
      if (fromEnv) throw new Error("direct access is set by DIRECT_HOSTNAME in the server's environment");
      if (!validHostname(hostname)) throw new Error("Enter a full hostname such as media.example.com");
      if (!/^(cf[a-z]{2}_)?[\w-]{40,}$/.test(apiToken)) throw new Error("That is not a Cloudflare API token (40+ characters, new ones start with cfut_). Create one at dash.cloudflare.com/profile/api-tokens with Zone: DNS: Edit and paste the whole token, not the Global API Key.");
      await findZone(f, apiToken, hostname); // proves the token can see the domain before anything is saved
      setSetting(o.db, "direct_hostname", hostname); setSetting(o.db, "direct_cf_token", apiToken);
      start();
    },
    clear() {
      if (fromEnv) throw new Error("direct access is set by DIRECT_HOSTNAME in the server's environment");
      setSetting(o.db, "direct_hostname", ""); setSetting(o.db, "direct_cf_token", "");
      stop();
    },
  };
}

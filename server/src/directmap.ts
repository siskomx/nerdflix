import { open as openPort } from "port-mapper";
import { isPublicIPv4 } from "./direct.js";

/** What an admin can see about direct access: the router mapping and whether anyone outside has actually reached the listener. */
export interface DirectState {
  address: string;
  map: string; // "starting", "ok via natpmp (external 443)", "failed: ..."
  mapped: boolean;
  lastOutside?: number; // epoch ms of the last request from a public address
}
export const newDirectState = (address: string): DirectState => ({ address, map: "starting", mapped: false });

/** Called for every request on the public listener: a public source address proves the port is open from the internet. */
export function noteOutside(state: DirectState, remote: string | undefined, now = Date.now()) {
  if (remote && isPublicIPv4(remote.replace(/^::ffff:/, ""))) state.lastOutside = now;
}

type Open = typeof openPort;

/**
 * Ask the router (PCP, NAT-PMP, UPnP) to forward `externalPort` to this host's `internalPort`, and keep it renewed. Retries every 10 minutes
 * while the router says no. `exact` so a taken port is a visible failure, not a silently different port nobody knows about.
 * ponytail: from a Docker bridge network NAT-PMP works, but UPnP/PCP may register the container's address; use host/macvlan networking there.
 */
export function startPortMap(state: DirectState, o: { externalPort: number; internalPort: number; gateway?: string; open?: Open; log?: (m: string) => void; retryMs?: number }): () => void {
  const log = o.log ?? console.log;
  const open = o.open ?? openPort;
  let timer: NodeJS.Timeout | undefined, handle: { close?: (cb: () => void) => void } | undefined, stopped = false;
  const attempt = (protocols?: string[]) => {
    open(o.internalPort, { externalPort: o.externalPort, exact: true, ipv6: false, description: "Nerdflix", checkLocalPort: false, ...(protocols ? { protocols } : {}), ...(o.gateway ? { gateway: o.gateway } : {}) } as never, ((err: Error | null, m: any) => {
      if (stopped) return void m?.close?.(() => {});
      if ((err || !m) && !protocols) return void attempt(["natpmp", "upnp"]); // PCP names this host's own address and a Docker bridge gets ADDRESS_MISMATCH; NAT-PMP / UPnP do not
      if (err || !m) {
        state.mapped = false; state.map = "failed: " + (err?.message ?? "no answer") + " (set up the router forward by hand if it has no UPnP / NAT-PMP)";
        log("direct access: router port mapping " + state.map);
        timer = setTimeout(() => attempt(), o.retryMs ?? 600_000).unref();
        return;
      }
      handle = m; state.mapped = true; state.map = `ok via ${m.via} (external ${m.externalIp ?? "?"}:${m.externalPort})`;
      log("direct access: router port mapping " + state.map);
    }) as never);
  };
  attempt();
  return () => { stopped = true; clearTimeout(timer); handle?.close?.(() => {}); };
}

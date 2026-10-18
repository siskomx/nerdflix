export interface Iface { name: string; address: string; family: string | number; internal: boolean }

const priv = (a: string) =>
  a.startsWith("192.168.") ? 3 : a.startsWith("10.") ? 2 : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 1 : 0;
const VIRTUAL = /vethernet|wsl|docker|virtualbox|vmware|hyper-v|tailscale|loopback|vboxnet|br-|veth/i;

/**
 * Address a TV on the same LAN can reach. Prefers 192.168/16 then 10/8; skips loopback, link-local, CGNAT (Tailscale)
 * and virtual adapters (WSL / Hyper-V / Docker), which look like private ranges but are not on the home network.
 */
export function pickLanAddress(ifaces: Record<string, Iface[] | undefined>): string | undefined {
  const cands: { a: string; score: number }[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (VIRTUAL.test(name)) continue;
    for (const i of list ?? []) {
      if ((i.family !== "IPv4" && i.family !== 4) || i.internal) continue;
      if (i.address.startsWith("169.254.") || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(i.address)) continue;
      const score = priv(i.address);
      if (score > 0) cands.push({ a: i.address, score });
    }
  }
  return cands.sort((x, y) => y.score - x.score)[0]?.a;
}

import type { ImportedChannel } from "../live.js";

// Xtream Codes API: {host}/player_api.php?username=&password= [&action=get_live_categories|get_live_streams],
// guide at {host}/xmltv.php, stream at {host}/live/{user}/{pass}/{id}.ts. Credentials go in the query/path of requests the SERVER makes.

const enc = encodeURIComponent;
export const xtreamApiUrl = (base: string, user: string, pass: string, action?: string) =>
  `${base}/player_api.php?username=${enc(user)}&password=${enc(pass)}${action ? `&action=${action}` : ""}`;
export const xtreamEpgUrl = (base: string, user: string, pass: string) => `${base}/xmltv.php?username=${enc(user)}&password=${enc(pass)}`;
export const xtreamStreamUrl = (base: string, user: string, pass: string, id: string) =>
  /^\d{1,12}$/.test(id) ? `${base}/live/${enc(user)}/${enc(pass)}/${id}.ts` : undefined;

export function parseAccount(j: unknown): { maxConnections: number } | string {
  const u = (j as { user_info?: Record<string, unknown> } | null)?.user_info;
  if (!u || typeof u !== "object") return "not an Xtream server";
  if (Number(u.auth) !== 1) return "login refused (check username and password)";
  if (typeof u.status === "string" && u.status.toLowerCase() !== "active") return `account is ${u.status}`;
  return { maxConnections: Math.max(1, Number(u.max_connections) || 1) };
}

const s = (v: unknown, max: number) => (typeof v === "string" || typeof v === "number" ? String(v).slice(0, max) : "");

export function parseXtreamChannels(streams: unknown, cats: unknown): ImportedChannel[] {
  if (!Array.isArray(streams)) return [];
  const names = new Map<string, string>();
  if (Array.isArray(cats)) for (const c of cats as Record<string, unknown>[]) names.set(s(c?.category_id, 20), s(c?.category_name, 80));
  const out: ImportedChannel[] = [];
  for (const e of streams as Record<string, unknown>[]) {
    const ref = s(e?.stream_id, 12), name = s(e?.name, 120).trim();
    if (!/^\d{1,12}$/.test(ref) || !name) continue;
    const logo = s(e.stream_icon, 500), epgId = s(e.epg_channel_id, 120);
    out.push({ ref, name, number: Number(e.num) > 0 ? Math.trunc(Number(e.num)) : undefined, group: names.get(s(e.category_id, 20)) || undefined, logo: /^https?:\/\//.test(logo) ? logo : undefined, epgId: epgId || undefined });
  }
  return out;
}

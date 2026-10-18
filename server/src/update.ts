/** Latest published image tag on ghcr (works with a read:packages token for a private package, anonymously for a public one). */
const REPO = process.env.UPDATE_REPO || "OWNER/nerdflix-server";

const ver = (v: string) => v.split(".").map(Number);
export function newer(a: string, b: string): boolean {
  const [x, y] = [ver(a), ver(b)];
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

/** Highest x.y.z in a tag list; null when there is none. */
export function latestTag(tags: string[]): string | null {
  return tags.filter((t) => /^\d+\.\d+\.\d+$/.test(t)).sort((a, b) => (newer(a, b) ? 1 : -1)).pop() ?? null;
}

export async function checkUpdate(current: string, token = process.env.GHCR_TOKEN, f: typeof fetch = fetch) {
  try {
    const auth: Record<string, string> = token ? { authorization: "Basic " + Buffer.from("x:" + token).toString("base64") } : {};
    const t = (await (await f(`https://ghcr.io/token?scope=repository:${REPO}:pull`, { headers: auth, signal: AbortSignal.timeout(8000) })).json()) as { token?: string };
    if (!t.token) throw new Error("registry refused the token");
    const r = await f(`https://ghcr.io/v2/${REPO}/tags/list?n=200`, { headers: { authorization: "Bearer " + t.token }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`registry ${r.status}`);
    const latest = latestTag(((await r.json()) as { tags?: string[] }).tags ?? []);
    return { current, latest, available: !!latest && /^\d/.test(current) && newer(latest, current), error: "" };
  } catch (e) {
    return { current, latest: null, available: false, error: (e as Error).message };
  }
}

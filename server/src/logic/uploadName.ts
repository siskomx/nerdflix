/** A safe single file name from the client's value: no folders, no hidden or partial files; null when nothing usable is left. */
export function uploadName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const n = raw.replace(/[\/]+/g, "/").split("/").pop()!.replace(/[\x00-\x1f<>:"|?*]/g, "_").trim().slice(0, 200);
  return !n || n.startsWith(".") || n.toLowerCase().endsWith(".part") ? null : n;
}

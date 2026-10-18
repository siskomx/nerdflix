/** Fixed-window counter per key (an IP). `hit` returns false once the key went over `max` within `windowMs`. */
export function createLimiter(max: number, windowMs: number, now: () => number = Date.now) {
  const seen = new Map<string, { n: number; reset: number }>();
  return {
    hit(key: string): boolean {
      const t = now();
      if (seen.size > 10_000) for (const [k, v] of seen) if (v.reset <= t) seen.delete(k); // ponytail: sweep only when big; ceiling is memory for 10k live keys
      const cur = seen.get(key);
      if (!cur || cur.reset <= t) { seen.set(key, { n: 1, reset: t + windowMs }); return true; }
      return ++cur.n <= max;
    },
    /** Is the key already over the limit (without counting)? */
    blocked(key: string): boolean {
      const cur = seen.get(key);
      return !!cur && cur.reset > now() && cur.n > max;
    },
  };
}

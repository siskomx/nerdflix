/**
 * Linear "TV channel" schedule computed from the clock, no stored state: the channel's items are shuffled with a seed per
 * cycle and laid end to end from a fixed epoch, so every client sees the same programme at the same moment.
 */
export interface ChannelItem { id: number; duration: number } // seconds
export interface Channel { id: string | number; items: ChannelItem[]; epoch: number } // epoch: ms
export interface Slot { item: ChannelItem; start: number; end: number } // ms
export interface Now extends Slot { offset: number; next: Slot } // offset: seconds into the item

const fnv = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };
const mulberry = (a: number) => () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

function shuffled(ch: Channel, items: ChannelItem[], cycle: number): ChannelItem[] {
  const rnd = mulberry(fnv(`${ch.id}:${cycle}`)), a = [...items];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** Order for one cycle. With 3+ items the first never repeats the previous cycle's last (that only swaps positions 0 and 1). */
function order(ch: Channel, items: ChannelItem[], cycle: number): ChannelItem[] {
  const a = shuffled(ch, items, cycle);
  if (items.length >= 3 && cycle > 0 && a[0].id === shuffled(ch, items, cycle - 1).at(-1)!.id) [a[0], a[1]] = [a[1], a[0]];
  return a;
}

/** What is on at time `t` (ms), the offset into it, and what follows. Undefined for a channel with nothing playable or `t` before the epoch. */
export function whatIsOn(ch: Channel, t: number): Now | undefined {
  const items = ch.items.filter((i) => i.duration > 0);
  if (!items.length || t < ch.epoch) return undefined;
  const total = items.reduce((s, i) => s + i.duration * 1000, 0);
  let cycle = Math.floor((t - ch.epoch) / total), at = (t - ch.epoch) - cycle * total, start = t - at;
  let list = order(ch, items, cycle);
  for (let i = 0; ; i++) {
    const len = list[i].duration * 1000;
    if (at < len) {
      const cur = { item: list[i], start, end: start + len };
      let nextItem = list[i + 1];
      if (!nextItem) nextItem = order(ch, items, cycle + 1)[0];
      return { ...cur, offset: (t - start) / 1000, next: { item: nextItem, start: cur.end, end: cur.end + nextItem.duration * 1000 } };
    }
    at -= len; start += len;
    if (i === list.length - 1) { cycle++; list = order(ch, items, cycle); i = -1; } // float rounding guard; normally unreachable
  }
}

/** Programme between two times (ms) for the guide grid, starting with whatever is on at `from`. */
export function guide(ch: Channel, from: number, to: number, max = 200): Slot[] {
  const out: Slot[] = [];
  let now = whatIsOn(ch, from);
  while (now && out.length < max) {
    out.push({ item: now.item, start: now.start, end: now.end });
    if (now.end >= to) break;
    now = whatIsOn(ch, now.end);
  }
  return out;
}

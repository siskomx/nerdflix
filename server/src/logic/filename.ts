export interface Parsed {
  title: string;
  year?: number;
  season?: number;
  episode?: number;
}

const TAGS = /^(480p|576p|720p|1080p|2160p|4k|uhd|hdr10?|dv|bluray|bdrip|brrip|webrip|web-?dl|web|hdtv|dvdrip|remux|x26[45]|h26[45]|hevc|avc|aac|ac3|eac3|dts|ddp?\d*|flac|atmos|proper|repack|extended|unrated|internal)$/i;
const SXXEXX = /^s(\d{1,2})e(\d{1,3})$/i;
const NXNN = /^(\d{1,2})x(\d{2,3})$/i;
const YEAR = /^\(?((?:19|20)\d{2})\)?$/;

/** Parse a media file's base name (no extension) into title / year / season / episode. */
export function parseName(base: string): Parsed {
  // Drop trailing "-GROUP" and treat dots/underscores as spaces.
  const tokens = base.replace(/[._]/g, " ").trim().split(/\s+/);
  const out: Parsed = { title: "" };
  const title: string[] = [];
  let done = false;
  for (const [i, t] of tokens.entries()) {
    let m: RegExpExecArray | null;
    if ((m = SXXEXX.exec(t) ?? NXNN.exec(t))) {
      out.season = Number(m[1]);
      out.episode = Number(m[2]);
      done = true;
    } else if (i > 0 && (m = YEAR.exec(t)) && !done) {
      out.year = Number(m[1]);
      done = true;
    } else if (i > 0 && TAGS.test(t.replace(/-.*$/, ""))) {
      done = true;
    } else if (!done) {
      title.push(t);
    }
  }
  out.title = title.join(" ");
  return out;
}

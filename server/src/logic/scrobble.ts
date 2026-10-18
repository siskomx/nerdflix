export interface Listen { artist: string; title: string; album?: string | null; durationSec: number }

/** Standard scrobble rule: tracks of 30 s or more, after half the track or 4 minutes, whichever comes first. */
export const shouldScrobble = (playedSec: number, durationSec: number) => durationSec >= 30 && playedSec >= Math.min(240, durationSec / 2);

/** ListenBrainz `submit-listens` body for one finished listen. */
export function listenBrainzBody(l: Listen, listenedAtSec: number) {
  return {
    listen_type: "single",
    payload: [{
      listened_at: Math.floor(listenedAtSec),
      track_metadata: {
        artist_name: l.artist, track_name: l.title, ...(l.album ? { release_name: l.album } : {}),
        additional_info: { media_player: "Nerdflix", duration: Math.round(l.durationSec) },
      },
    }],
  };
}

/** Tokens are pasted by hand; reject obvious junk before storing (ListenBrainz tokens are UUIDs, but do not insist on it). */
export const validToken = (t: unknown): t is string => typeof t === "string" && /^[\w-]{8,100}$/.test(t.trim());

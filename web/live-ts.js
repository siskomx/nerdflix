// The video libraries are large, so each one loads the first time a stream needs it.
const loading = {};
const library = (name, file) => window[name] ? Promise.resolve(window[name]) : loading[name] ??= new Promise(done => {
  const script = document.createElement("script");
  script.onload = () => done(window[name]);
  script.onerror = () => { delete loading[name]; script.remove(); done(undefined); };
  script.src = new URL("vendor/" + file, import.meta.url).href;
  document.head.append(script);
});
export const loadHls = () => library("Hls", "hls.min.js");

export async function liveTransport() {
  return (await library("mpegts", "mpegts.js"))?.getFeatureList().mseLivePlayback ? "mpegts" : undefined;
}

export function isLiveTransport(offer) {
  return offer?.live === true && offer.mode === "direct"
    && /^\/api\/stream\/live\/\d+\/channel\.ts\?/.test(offer.url);
}

export function attachLiveTransport(video, url, failed) {
  const { mpegts } = window;
  if (!mpegts?.getFeatureList().mseLivePlayback) throw new Error("This browser cannot play live MPEG-TS");
  const player = mpegts.createPlayer(
    { type: "mpegts", isLive: true, url, cors: false, withCredentials: false },
    { enableStashBuffer: false, autoCleanupSourceBuffer: true,
      autoCleanupMaxBackwardDuration: 30, autoCleanupMinBackwardDuration: 10 },
  );
  let active = true;
  const stop = () => {
    if (!active) return;
    active = false;
    player.destroy();
  };
  player.on(mpegts.Events.ERROR, () => queueMicrotask(() => {
    if (!active) return;
    stop();
    failed();
  }));
  try {
    player.attachMediaElement(video);
    player.load();
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}

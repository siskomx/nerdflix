export function liveTransport() {
  return window.mpegts?.getFeatureList().mseLivePlayback ? "mpegts" : undefined;
}

export function isLiveTransport(offer) {
  return offer?.live === true && offer.mode === "direct"
    && /^\/api\/stream\/live\/\d+\/channel\.ts\?/.test(offer.url);
}

export function attachLiveTransport(video, url, failed) {
  if (!liveTransport()) throw new Error("This browser cannot play live MPEG-TS");
  const { mpegts } = window;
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

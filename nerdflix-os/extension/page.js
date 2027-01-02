// The browser's own menu (a long press) offers tools and windows that have no place on this device.
addEventListener("contextmenu", event => event.preventDefault(), true);

if (window !== top) {
  // Frames get neither, but they say when they are touched, so that the home button can come back.
  let last = 0;
  addEventListener("pointerdown", event => {
    if (!event.isTrusted || Date.now() - last < 300) return;
    last = Date.now();
    chrome.runtime.sendMessage({ touched: [event.clientX, event.clientY] }).catch(() => {});
  }, { capture: true, passive: true });
} else if (location.origin === new URL(NERDFLIX).origin) {
  // Nerdflix asks with postMessage({ nerdflixOs: id, ask }) and hears back { nerdflixOsReply: id, value or error }.
  addEventListener("message", event => {
    if (event.source !== window || event.origin !== location.origin || !event.data?.nerdflixOs) return;
    const answer = reply => postMessage({ nerdflixOsReply: event.data.nerdflixOs, ...reply }, location.origin);
    chrome.runtime.sendMessage(event.data.ask).then(reply => answer(reply ?? { error: "No answer." }), error => answer({ error: error.message }));
  });
  document.documentElement.dataset.nerdflixOs = "1";
} else {
  // A way back to Nerdflix from any website opened from the dock. As a popover it shows above everything, full screen too.
  const host = document.createElement("div");
  host.popover = "manual";
  const root = host.attachShadow({ mode: "closed" }); // the website can neither see inside nor restyle it
  host.style.cssText = "all:initial!important;position:fixed!important;inset:auto auto 16px 16px!important;z-index:2147483647!important";
  const style = document.createElement("style");
  style.textContent = `:host{display:block}div{display:flex;gap:10px;transition:opacity .4s}button{display:grid;place-items:center;width:56px;height:56px;padding:0;border:1px solid #ffffff30;border-radius:18px;background:#10141be6;color:#ff4254;box-shadow:0 8px 24px #0009;cursor:pointer;transition:transform .28s cubic-bezier(.3,1.6,.5,1)}
.quiet{opacity:0;pointer-events:none}button:active{transform:scale(.86)}`;
  const bar = document.createElement("div");
  const keys = [];
  const key = (label, path, run) => {
    const button = document.createElement("button");
    button.setAttribute("aria-label", label);
    button.innerHTML = `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2"><path d="${path}"/></svg>`;
    button.onclick = event => { if (event.isTrusted) run(); };
    bar.append(button);
    keys.push([button, run]);
  };
  key("Back to Nerdflix", "M3 11l9-8 9 8v9h-6v-6H9v6H3z", () => chrome.runtime.sendMessage("home"));
  key("Previous page", "M15 4l-8 8 8 8", () => history.back());
  root.append(style, bar);
  // They fade out while you watch. The first touch brings them back, so nobody leaves by accident.
  let timer;
  const wake = () => {
    if (bar.classList.contains("quiet")) raise();
    bar.classList.remove("quiet");
    clearTimeout(timer);
    timer = setTimeout(() => bar.classList.add("quiet"), 4000);
  };
  // Shown last is shown on top, so show it again when something else went full screen.
  const raise = () => { try { if (!host.isConnected) document.documentElement.append(host); host.hidePopover(); host.showPopover(); } catch {} };
  // With a video in full screen, the browser shows these buttons but gives every touch to the video. So look where it landed.
  const pressed = (x, y) => {
    if (!document.fullscreenElement || bar.classList.contains("quiet")) return false;
    const hit = keys.find(([button]) => { const at = button.getBoundingClientRect(); return x >= at.left && x <= at.right && y >= at.top && y <= at.bottom; });
    hit?.[1]();
    return !!hit;
  };
  addEventListener("pointerdown", event => { if (event.isTrusted && event.target !== host && pressed(event.clientX, event.clientY)) { event.preventDefault(); event.stopImmediatePropagation(); } }, true);
  for (const type of ["pointermove", "pointerdown", "touchstart", "keydown"]) addEventListener(type, wake, { capture: true, passive: true });
  // Touches inside a frame, such as an embedded player, never reach this page. The frame tells when it got one.
  const show = () => { document.documentElement.append(host); raise(); wake(); };
  document.documentElement ? show() : addEventListener("DOMContentLoaded", show, { once: true });
  // The bottom corner belongs to the player's own buttons then. Halfway up the left side is free.
  document.addEventListener("fullscreenchange", () => { host.style.setProperty("bottom", document.fullscreenElement ? "calc(50vh - 28px)" : "16px", "important"); raise(); wake(); });
  chrome.runtime.onMessage.addListener(message => { if (message.touched) { pressed(...message.touched); wake(); } });
}

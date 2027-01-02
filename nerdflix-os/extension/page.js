if (window !== top) {
  // frames get neither
} else if (location.origin === new URL(NERDFLIX).origin) {
  // Nerdflix asks with postMessage({ nerdflixOs: id, ask }) and hears back { nerdflixOsReply: id, value or error }.
  addEventListener("message", event => {
    if (event.source !== window || event.origin !== location.origin || !event.data?.nerdflixOs) return;
    const answer = reply => postMessage({ nerdflixOsReply: event.data.nerdflixOs, ...reply }, location.origin);
    chrome.runtime.sendMessage(event.data.ask).then(reply => answer(reply ?? { error: "No answer." }), error => answer({ error: error.message }));
  });
  document.documentElement.dataset.nerdflixOs = "1";
} else {
  // A way back to Nerdflix from any website opened from the dock.
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "closed" }); // the website can neither see inside nor restyle it
  host.style.cssText = "all:initial!important;position:fixed!important;left:16px!important;bottom:16px!important;z-index:2147483647!important";
  const button = document.createElement("button");
  button.setAttribute("aria-label", "Back to Nerdflix");
  button.innerHTML = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 11l9-8 9 8v9h-6v-6H9v6H3z"/></svg>';
  const style = document.createElement("style");
  style.textContent = `button{display:grid;place-items:center;width:56px;height:56px;border:1px solid #ffffff30;border-radius:18px;background:#10141be6;color:#ff4254;box-shadow:0 8px 24px #0009;cursor:pointer;opacity:1;transition:opacity .4s,transform .28s cubic-bezier(.3,1.6,.5,1)}
button.quiet{opacity:0}button:active{transform:scale(.86)}`;
  root.append(style, button);
  button.onclick = event => { if (event.isTrusted) chrome.runtime.sendMessage("home"); };
  // It fades out while you watch and comes back with any touch or movement.
  let timer;
  const wake = () => {
    button.classList.remove("quiet");
    clearTimeout(timer);
    timer = setTimeout(() => button.classList.add("quiet"), 4000);
  };
  for (const type of ["pointermove", "pointerdown", "keydown"]) addEventListener(type, wake, { capture: true, passive: true });
  const show = () => { document.documentElement.append(host); wake(); };
  document.documentElement ? show() : addEventListener("DOMContentLoaded", show, { once: true });
  // In full screen only what is inside the full-screen element shows, so move in when that can hold it.
  document.addEventListener("fullscreenchange", () => {
    const full = document.fullscreenElement;
    (full && !/^(VIDEO|IFRAME|CANVAS|IMG)$/.test(full.tagName) ? full : document.documentElement).append(host);
  });
}

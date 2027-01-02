// Shows while Nerdflix does not answer, and goes back as soon as it does.
const local = new URL(NERDFLIX).hostname === "127.0.0.1", say = document.getElementById("say"), own = document.getElementById("own");
let tries = 0;
async function look() {
  if (await fetch(NERDFLIX + "/api/health", { signal: AbortSignal.timeout(4000) }).then(reply => reply.ok, () => false)) return location.replace(NERDFLIX + "/?device");
  if (++tries > 4) {
    say.textContent = local ? "Nerdflix is taking long to start. If this stays, switch the device off and on." : `The Nerdflix at ${new URL(NERDFLIX).host} does not answer. Check that it is on and that this device is on the same network.`;
    own.hidden = local;
  }
  setTimeout(look, 1500);
}
own.onclick = async () => {
  own.disabled = true;
  say.textContent = "Switching over…";
  const answer = await chrome.runtime.sendMessage("own");
  if (answer?.error) { say.textContent = answer.error; own.disabled = false; }
};
look();

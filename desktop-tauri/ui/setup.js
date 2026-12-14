const form = document.querySelector("form");
const address = document.querySelector("#address");
const status = document.querySelector("#status");
const button = form.querySelector("button");
const find = document.querySelector("#find");
const servers = document.querySelector("#local-servers");
const importButton = document.querySelector("#import");
const invoke = window.__TAURI__.core.invoke;

let retry;

function setBusy(busy) {
  button.disabled = importButton.disabled = find.disabled = busy;
  for (const result of servers.querySelectorAll("button")) result.disabled = busy;
}

async function openConnection(command, args) {
  clearTimeout(retry);
  setBusy(true);
  status.textContent = "Connecting…";
  try {
    await invoke(command, args);
    status.textContent = "";
  } catch (error) {
    status.textContent = String(error);
    if (command === "connect" && args.address === null) retry = setTimeout(() => { if (!address.value) void connect(null); }, 5000);
  } finally {
    setBusy(false);
  }
}

const connect = (address) => openConnection("connect", { address });
find.addEventListener("click", async () => {
  clearTimeout(retry);
  setBusy(true);
  servers.hidden = true;
  servers.replaceChildren();
  status.textContent = "Looking for Nerdflix on your local network…";
  try {
    const found = await invoke("find_servers");
    for (const origin of found) {
      const item = document.createElement("li");
      const choose = document.createElement("button");
      choose.type = "button";
      choose.textContent = origin;
      choose.addEventListener("click", () => {
        address.value = origin;
        address.focus();
      });
      item.append(choose);
      servers.append(item);
    }
    servers.hidden = !found.length;
    status.textContent = found.length
      ? "Choose an address, then select Connect."
      : "No local servers found. You can still enter an address.";
  } catch (error) {
    status.textContent = String(error);
  } finally {
    setBusy(false);
  }
});
importButton.addEventListener("click", () => void openConnection("import_electron_server"));

form.addEventListener("submit", (event) => {
  event.preventDefault();
  void connect(address.value);
});

void connect(null);

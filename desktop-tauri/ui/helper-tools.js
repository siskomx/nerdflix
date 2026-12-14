{
  const { invoke } = window.__TAURI__.core;
  const panel = document.querySelector("#helper-tools");
  const list = panel.querySelector("ul");
  const status = panel.querySelector("[role=status]");
  let busy = false;

  async function refresh() {
    const helpers = await invoke("helper_status");
    list.replaceChildren(...helpers.map((item) => {
      const row = document.createElement("li");
      row.append(item.name + " · " + item.purpose + " · " + (item.installed ? "Installed" : "Missing"));
      if (!item.installed && item.can_install) {
        const install = document.createElement("button");
        install.type = "button";
        install.textContent = "Install " + item.name;
        install.addEventListener("click", () => void installHelper(item));
        row.append(install);
      }
      return row;
    }));
    return helpers;
  }

  async function installHelper(item) {
    if (busy) return;
    busy = true;
    for (const button of list.querySelectorAll("button")) button.disabled = true;
    status.textContent = "";
    try {
      if (!await invoke("install_helper", { helper: item.helper })) {
        status.textContent = "Installation cancelled.";
        return;
      }
      const latest = (await refresh()).find((helper) => helper.helper === item.helper);
      status.textContent = latest?.installed
        ? item.name + " is installed."
        : "WinGet finished. Reopen Nerdflix if the helper is still missing.";
    } catch (error) {
      status.textContent = String(error);
    } finally {
      busy = false;
      for (const button of list.querySelectorAll("button")) button.disabled = false;
    }
  }

  panel.addEventListener("toggle", async () => {
    if (!panel.open || busy) return;
    status.textContent = "";
    try {
      const helpers = await refresh();
      if (helpers.some((helper) => !helper.installed && !helper.can_install)) {
        status.textContent = "Windows Package Manager is unavailable. Install missing helpers separately.";
      }
    } catch (error) {
      status.textContent = String(error);
    }
  });
}

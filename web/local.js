import { deviceLibrary } from "./device-library.js";

const close = deviceLibrary(document.querySelector("#device"));
window.addEventListener("pagehide", () => close?.(), { once: true });

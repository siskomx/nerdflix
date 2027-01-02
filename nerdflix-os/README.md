# Nerdflix OS

Turns an old laptop or tablet into a Nerdflix device. It starts to the Nerdflix logo and opens straight into Nerdflix, with no desktop. Wi-Fi, sound, drives, power and updates are all set by touch.

Underneath is Debian 13 with the [labwc](https://labwc.github.io) window manager and Chromium. What makes it Nerdflix OS is one package, `nerdflix-os`, and one small Rust program in it, `nerdflix-device`.

It needs a 64-bit Intel or AMD computer that starts with UEFI, with 2 GB of memory or more.

## Install it

1. Get `nerdflix-os.img.xz` from the [releases](https://github.com/siskomx/nerdflix/releases), or build it yourself (below).
2. Write it to a USB stick of 8 GB or more with [balenaEtcher](https://etcher.balena.io). **This erases the stick.**
3. Start the laptop from the stick. Its own drive is not touched.

To install on the laptop's own drive, write the same image to that drive. **That erases everything on it.**

Already running Debian 13 without a desktop? Install only the package: `sudo apt install ./nerdflix-os_VERSION_amd64.deb`.

There is nothing to type at the first start. The device makes its own codes, signs itself in and asks for your Wi-Fi.

## Use it

- **Corner button** (clock, Wi-Fi, battery): volume, brightness, sleep, restart and off.
- **Settings > Device**: Wi-Fi, Bluetooth, speakers, screen size and direction, drives, time zone, keyboard, updates, and starting over.
- **Dock**: change it in **Settings > Appearance & playback > Dock**. Websites you add open full screen, with a home button at the bottom left. It fades while you watch; touch the screen to bring it back.
- **Netflix, Disney+, Prime Video**: first turn on **Settings > Device > Paid streaming**. They need Google's Widevine module, and its licence does not let us include it, so the device downloads it from Google. Without a hardware-protected picture path, expect these services to limit the quality, often to 720p or lower.
- **USB drives** open by themselves, inside the media folder under `Drives`. Add the folder to a library to play from it, and eject it before unplugging.
- **Other devices** can use this library after you turn that on under **About this device**.
- **Updates**: Debian security updates install by themselves. Nerdflix OS updates wait for your tap, and the device goes back to the previous version if the new one does not start.
- **Power button**: sleeps. Hold it to switch off.

Anyone holding the device has the rights of whoever signed in on it. For children, sign out and choose **Pair this device**, then approve it for a Kids profile.

## For the curious

Press Ctrl+Alt+F2 and sign in as `owner`. The code is under **Settings > Device > About this device**. Ctrl+Alt+F1 goes back.

- Films on the device itself go in `/srv/media`.
- Server settings such as `TMDB_API_KEY=...` go in `/etc/nerdflix/local.env`.
- To show a server elsewhere instead of the one on this device, put `NERDFLIX_URL=http://nerdflix.local:8080` in `/etc/nerdflix/kiosk.env`, delete `/etc/nerdflix/admin_token` and restart.
- `sudo journalctl -b` shows the log.

## Build it

On Debian or Ubuntu, with Rust:

```sh
nerdflix-os/package.sh out                                  # the package
sudo nerdflix-os/image.sh out/nerdflix-os_*_amd64.deb       # the USB image, out/nerdflix-os.img
```

`image.sh` lists the packages it needs at the top. Set `COMPRESS=1` to get `nerdflix-os.img.xz`.

## Test it

`test/boot.sh` starts a copy of the image in an emulator, as a laptop with 2 GB of memory and a processor from 2008. `test/walk.js` then uses it like a person would, with real touches. `test/controls.js` checks the controls in a plain browser in a few seconds.

## Files

| Path | What it is |
|---|---|
| `device/` | `nerdflix-device`, in Rust: keeps the screen running, answers the controls and does the few jobs that need root |
| `extension/` | The link between Nerdflix in the browser and `nerdflix-device`, and the home button on websites |
| `system/` | Files that go onto the system as they are: services, permissions, start-up logo |
| `package.sh`, `image.sh` | Build the package and the USB image |
| `../web/device-os.js` | The controls you see |

The browser talks to `nerdflix-device` through Chromium's native messaging, so there is no network port to protect. Only the Nerdflix page itself can ask, never a website. Jobs that need root are a fixed list of services without any input.

## Goals

Works in the emulator:

- [x] First start without typing codes; Wi-Fi, time zone and streaming by touch
- [x] Sound, screen size and direction, keyboard on the screen, drives, sleep, restart, off
- [x] Comes back by itself when the browser, the window manager or the server crashes
- [x] Runs in 2 GB of memory

Needs a try on real hardware:

- [ ] Wi-Fi cards, Bluetooth, battery, brightness, waking from sleep, turning with the sensor
- [ ] Video decoding by the graphics chip
- [ ] Secure Boot, and tablets that only start 32-bit UEFI files

Not there yet:

- [ ] An installer that copies the stick to the laptop's own drive
- [ ] The home button while a site shows its video in full screen. Leave full screen first.
- [ ] Computers that only start the old BIOS way

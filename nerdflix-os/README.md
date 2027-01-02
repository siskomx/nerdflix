# Nerdflix OS

Turns an old laptop or tablet into a Nerdflix device. It starts to the Nerdflix logo and opens straight into Nerdflix, with no desktop. Wi-Fi, sound, drives, power and updates are all set by touch.

Underneath is Debian 13 with the [labwc](https://labwc.github.io) window manager and Chromium. What makes it Nerdflix OS is one package, `nerdflix-os`, and one small Rust program in it, `nerdflix-device`.

It needs a 64-bit Intel or AMD computer with 2 GB of memory or more. Both UEFI and older BIOS computers work.

Nobody has to type a command, at any point. Everything below is done by touch.

## Install it

1. Get `nerdflix-os.img.xz` from the [releases](https://github.com/siskomx/nerdflix/releases).
2. Write it to a USB stick of 8 GB or more with [balenaEtcher](https://etcher.balena.io). **This erases the stick.**
3. Start the laptop from the stick. It asks for your Wi-Fi, where you are, and whether you want a PIN. The laptop's own drive is not touched.
4. Like it? **Settings > Device > Install on this computer** moves it to the laptop's own drive, with everything you set up. **This erases that drive, Windows included.**

## Use it

- **Corner button** (clock, Wi-Fi, battery): volume, brightness, lock, sleep, restart and off.
- **Settings > Device** has the rest: Wi-Fi, Bluetooth, sound, screen, lock, files, drives, clock, keyboard, updates and help.
- **Films**: plug in a USB drive and it opens by itself. Under **Files**, tap the three dots next to a film or folder to copy it to this device. Movies, TV Shows, Home videos, Music and Books are libraries from the start. Eject a drive before unplugging it.
- **Dock**: change it in **Settings > Appearance & playback > Dock**. Websites you add open full screen, with buttons to go home and back. They fade while you watch. The first touch brings them back. The Windows key or Home key also leads home.
- **Netflix, Disney+, Prime Video**: first turn on **Paid streaming**. They need Google's Widevine module, and its licence does not let us include it, so the device downloads it from Google. Without a hardware-protected picture path, expect these services to limit the quality, often to 720p or lower.
- **Lock**: with a PIN, the device asks for it when it starts, wakes up, or after the screen switched itself off. Forgot it? Hold **Forgot the PIN?** to start over. That removes your accounts, but not your films.
- **TV**: with a TV plugged in, choose **This screen**, **The TV** or **Both** under **Screen**. Unplug it and the laptop's own screen comes back.
- **Hotel Wi-Fi** that wants you to sign in: tap the corner button, then **Sign in to this Wi-Fi**.
- **Library**: let other devices use this library, or show the Nerdflix of another computer at home instead.
- **Posters and descriptions** need a free TMDB key: **Settings > Advanced**.
- **Updates**: Debian security updates install by themselves. Nerdflix OS updates wait for your tap, and the device goes back to the previous version if the new one does not start.
- **Power button**: sleeps. Hold it to switch off.
- **Help**: saves a report on a USB drive for whoever helps you, or starts over as a new device. Giving it away? Tick the box to delete the films too.

For children, sign out and choose **Pair this device**, then approve it for a Kids profile. They can change the sound, screen and Wi-Fi, but not the device itself. Set a PIN first, or they can sign in as the owner again.

## How it is protected

- No passwords come with it. Each device makes its own code, and nobody can log in to a text screen or from outside.
- A firewall drops everything from the network except what Nerdflix needs. The library only answers other devices after you turn that on.
- Keyboard shortcuts that would open browser windows, developer tools or files do nothing.
- The server and the browser run as separate users with few rights, and cannot read each other's data. Websites get no camera, microphone, location or device controls.
- The PIN is kept as a slow hash, and after five wrong guesses each next one has to wait longer.
- Work that needs full rights is a fixed list of jobs, and each checks what it is asked.

What it does **not** do: the drive is not encrypted. The PIN keeps people out of a running device, but someone who takes the drive out, or starts the computer from another stick, can read it. Updates are checked against the checksum GitHub publishes, not against a separate signature, so they are as safe as the GitHub account behind them.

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

The browser talks to `nerdflix-device` through Chromium's native messaging, so there is no network port to protect. Only the Nerdflix page itself can ask, never a website. Jobs that need root are a fixed list of services. Two of them read one word from the screen (an address or a drive) and only accept it after checking it themselves.

## Goals

Works in the emulator:

- [x] Set up, used, repaired and installed without typing a command
- [x] Wi-Fi, sound, screen size and direction, a second screen, drives, files, lock, sleep, restart, off
- [x] Comes back by itself when the browser, the window manager, the lock screen or the server crashes
- [x] Runs in 2 GB of memory
- [x] Installs on the computer's own drive

Needs a try on real hardware:

- [ ] Wi-Fi cards, Bluetooth, battery, brightness, warmer colours, waking from sleep, turning with the sensor
- [ ] A real TV on HDMI
- [ ] Video decoding by the graphics chip

Not there yet:

- [ ] An encrypted drive
- [ ] Signed updates
- [ ] Languages other than English, and a screen reader

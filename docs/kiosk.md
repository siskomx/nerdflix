# Nerdflix OS

Turns an old laptop or tablet into a Nerdflix device. It starts to the Nerdflix logo, then opens Nerdflix with no desktop. Tap a text field and an on-screen keyboard appears. Underneath is Debian 13 with the [labwc](https://labwc.github.io) window manager, Chromium, and the published Rust server.

It needs a 64-bit Intel or AMD computer that starts with UEFI. Plan for 4 GB of memory if the server runs on it too, or 2 GB as a screen for another server.

## Make the USB stick

You need Docker, on Linux, Windows or a Mac, and about 15 GB free. From the repository root:

```sh
docker build --platform linux/amd64 -f deploy/kiosk/Dockerfile --build-arg TIMEZONE=America/Chicago -o out .
```

| Build argument | Default | Use |
|---|---|---|
| `TIMEZONE` | `UTC` | Your time zone, for the TV guide |
| `KEYBOARD` | `us` | Layout of the physical keyboard |
| `OPTIONS` | none | `--server http://nerdflix.local:8080` to show a server you already have. `--share` to let other devices on your network use this one |

Write `out/nerdflix-os.img` to a USB stick of 8 GB or more with [balenaEtcher](https://etcher.balena.io) or Rufus (DD mode). **This erases the stick.** Start the laptop from it. The laptop's own drive is not touched, and the system grows to fill the stick.

`out/admin-code.txt` holds the admin code. Type it once under **Admin sign-in**. The code is also inside the image, so keep the image to yourself. Docker may reuse the code when you build again; add `--no-cache` for a new one and for the newest server.

To install on the laptop's drive, write the same image to that drive. **That erases everything on it.**

## Or install on Debian

On a fresh Debian 13 with no desktop selected:

```sh
sudo bash deploy/kiosk/install.sh                  # library and screen on this machine
sudo bash deploy/kiosk/install.sh --server http://nerdflix.local:8080   # screen only
```

`--media DIR` sets the media folder, which is `/srv/media` by default. Run the script again to update Nerdflix. Your library and sign-in stay.

## Everyday use

- **Wi-Fi:** press Ctrl+Alt+F2, sign in as `owner` with the admin code, and run `sudo nmtui`. Ctrl+Alt+F1 goes back. This is for the USB image; the Debian installer sets up its own network.
- **Media:** copy files to `/srv/media`, then add the folder in **Settings > Libraries**.
- **Power button:** sleeps. Hold it to turn off.
- **Update the image's server:** as `owner`, run `sudo nerdflix-install` with the same options as in `OPTIONS`. Debian security updates install by themselves.
- **Own server settings:** put lines such as `TMDB_API_KEY=...` in `/etc/nerdflix/local.env` and restart.
- **Something is wrong:** `sudo journalctl -b` shows the log.

Anyone holding the device has the rights of whoever signed in on it. For children, choose **Pair this device** and approve it for a Kids profile instead of typing the admin code.

## Not there yet

- Turning the picture when the tablet turns, and switching the screen off when idle.
- Wi-Fi, sound and power controls by touch.
- Paid services such as Netflix. Their sites need the Widevine module, which Debian's Chromium does not include.
- Bluetooth sound, and computers that only start the old BIOS way.

# External libraries (SMB, SFTP, FTP, WebDAV, S3)

## Remote shares (built in)

**Settings > Library > Remote shares**: pick a type, enter the address and credentials, optionally a category, and press *Connect share*. The server mounts the share read-only with rclone at `/remotes/<id>` and adds it as a library, so scanning, probing, direct play and transcoding work as for local folders. Run *Scan library* afterwards.

| Type | Fields |
|---|---|
| SMB | host, user (blank = guest), password, share/folder (e.g. `Media`) |
| SFTP / FTP | host, user, password, folder |
| WebDAV | URL, user, password, folder |
| S3 | endpoint (blank = AWS), access key, secret key, bucket/folder |

- Credentials are encrypted (AES-256-GCM) with a key in the data volume (`remotes.key`) and are never returned by the API. They are not included in backups; re-enter them after a restore.
- Shares remount at server start. A share that is down, or a folder that does not exist, shows as *offline* with a **Retry** button and its files stay in the library (see Offline shares below).
- The container needs FUSE: `docker-compose.yml` grants `SYS_ADMIN`, `/dev/fuse` and `apparmor:unconfined` to `server`. If you do not want that, remove those lines; remote shares are then disabled and you can mount shares on the host instead (below).
- Cloud drives that need a browser sign-in (Google Drive, OneDrive) are not supported yet.
- Tested: SMB guest access to an Unraid share from Docker Desktop (mount, scan, HEVC transcode, remount after restart, remove). SFTP, FTP, WebDAV and S3 against rclone's own servers in Docker (mount, scan, play). They have not been run against a NAS or a cloud provider.

## Host mounts (alternative)

Mount on the Docker host and point `MEDIA_DIR` at it:

```bash
sudo mount -t cifs //nas/media /mnt/nas -o ro,guest,uid=1000   # or nfs
```

On Unraid, `/mnt/user/<share>` is already a folder: set `MEDIA_DIR=/mnt/user/Media`.  Full steps: `unraid.md`.

## Offline shares

Each library is scanned on its own. If one share is down, its files stay in the library (shown as offline under Settings > Library issues) and the other libraries still scan. A scan only fails outright if every library is unreachable.

## Sharing a member's HDHomeRun (desktop app)

A member can share a tuner on their own network without a VPN or router changes:

1. Admin: **Settings > Live TV > Sharing apps**, enter the member's name, press *Create sharing key* and send them the key (shown once).
2. Member: in the desktop app, tray menu **Share my TV tuner…**, enter the server address and key, press *Find* (or type the tuner's IP) and *Start sharing*. The app connects out to the server and keeps the PC awake while sharing.
3. Admin: when the app shows *Online*, press *Add their tuner*. The channels join the guide like any other source.

The member's PC converts the video to 720p H.264 (about 3 Mbps; GPU encoders selectable) before it goes up, so a normal home upload link is enough. The server then packages it as HLS for viewers, who never talk to the member's network. Needs `ffmpeg` on the member's PC (`winget install Gyan.FFmpeg`). Not yet tested against a real HDHomeRun. Folder sharing and re-encoding avoidance on the server are not built yet.

### Sharing a member's folders (desktop app)

In the same Share window the member can press **Add folder…**. The folders are served read-only by their app through the same outbound connection (`/fs/<name>/…`, Range supported, dotfiles hidden, symlinks that leave the folder refused). An admin presses **Add their folders** under Settings, Live TV, Sharing apps: each folder is mounted on the server with rclone's `http` backend (so it needs rclone/FUSE like other remote shares) and added as a library. Streaming a movie therefore crosses the member's upload link at the file's own bitrate; there is no transcoding for folders. Removing the app leaves the mounts; delete them under Remote shares.

TV from a sharing app is already 720p H.264/AAC, so the server only re-segments it to HLS (`-c copy`). Picking another audio track or a burned-in subtitle falls back to a full transcode.

The Share window has an **Install ffmpeg** button (winget) when ffmpeg is missing.

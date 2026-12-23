# Running on Unraid

The server is a plain Docker Compose stack, so on Unraid use the **Docker Compose Manager** plugin (Community Apps). There is no published image yet: Compose builds it from this repo.

## Steps

1. Put the repo on the array or cache, e.g. `/mnt/user/appdata/nerdflix` (`git clone`, or copy the folder over SMB).
2. Copy `.env.example` to `.env` in that folder and set:
   ```
   MEDIA_DIR=/mnt/user/Media          # your media share, used directly (no rclone needed on Unraid)
   BIND=0.0.0.0                       # so TVs and phones on the LAN can reach it (and Cast can fetch streams)
   PORT=8080
   PUBLIC_URL=http://<unraid-ip>:8080 # for Cast
   TMDB_API_KEY=<your own key>
   ```
3. In Docker Compose Manager add a stack, point it at that folder, press **Compose Up**.
4. Open `http://<unraid-ip>:8080`. The first start prints the admin token once: `docker logs nerdflix-server-1 | grep "FIRST RUN"`.
5. In Settings > Library add the folders under `/media` (for example `/media/Movies`).

## Without Docker Compose Manager (what the maintainer runs)

`deploy/unraid.sh` does it all with plain `docker run`: creates appdata and an SSD-cache transcode dir with the right owner (the container runs as uid 1000), keeps a stable admin token in `/mnt/user/appdata/nerdflix/admin_token`, caps memory at 2 GB, passes `/dev/dri` for GPU transcoding, and recreates the container. Re-running it is the upgrade path.

```bash
docker save nerdflix-server | ssh root@<unraid> docker load   # or set HMP_IMAGE to a ghcr.io tag
ssh root@<unraid> 'sh -s' < deploy/unraid.sh
```

Server settings that must survive updates (`BACKUP_COPY_DIR`, `BACKUP_PUT_URL`, `HEARTBEAT_URL`, ...): put `NAME=value` lines in `/mnt/user/appdata/nerdflix/server.env`; `unraid.sh` passes the file to the container.

Tunables (env vars before `sh`): `HMP_IMAGE`, `MEDIA_DIR`, `MEDIA_MODE`, `PORT`, `SERVER_MEM`, `HLS_DIR`, `TMDB_API_KEY`, `HW_ENCODER`.

## Uploads

Settings > Upload (admin) sends files from the browser into a library folder. `deploy/unraid.sh` mounts `$MEDIA/Uploads` (override with `UPLOADS_DIR`) read-write at `/media/Uploads` while the rest of the media stays read-only. One-time setup: in Settings > Libraries add `/media/Uploads` as a library (pick a category), then choose it in the Upload box. Files are written as `.part` and renamed when complete; an existing name gets ` (1)` appended, nothing is overwritten.

## GPU transcoding

- **AMD / Intel iGPU:** VAAPI. The image ships `mesa-va-drivers`; the whole pipeline (decode, scale, encode) runs on the GPU, about 15x less CPU than software decode. HDR tone-mapping and burned-in subtitles stay on the CPU. If the GPU cannot decode a source, the server retries that stream with software decode. With compose add `-f docker-compose.vaapi.yml`.
- **Nvidia:** NVENC, see below. **Intel older/QSV:** `HW_ENCODER=h264_qsv`.

## Notes

- **Writable media (rename after match):** set `MEDIA_MODE=rw` in `.env`. Default is read-only.
- **Database:** lives in the `db` Docker volume (inside `docker.img`/appdata), not on the media share. Use Settings > Backup to export it.
- **Hardware transcoding (QSV/NVENC details):** Intel iGPU (QSV) needs `/dev/dri` passed to the server container, add `devices: ["/dev/dri:/dev/dri"]` under `server` and set `HW_ENCODER=h264_qsv`. NVIDIA needs the Unraid Nvidia driver plugin plus the NVIDIA runtime. Each encoder is test-encoded at start and falls back to software, so a wrong setting is harmless.
- **Remote access:** Tailscale has an Unraid plugin; the compose `tailscale` sidecar also works (`TS_AUTHKEY` in `.env`). Do not forward port 8080 to the internet without the cloudflared `public` profile or Tailscale.
- **Remote shares from another box** (SMB/SFTP/...) are mounted by the server container itself, see `external-libraries.md`. The `SYS_ADMIN` + `/dev/fuse` settings in `docker-compose.yml` are what that needs.
- **Auto-update (published image):** create a GitHub token with only `read:packages`, then on Unraid: `echo TOKEN | docker login ghcr.io -u OWNER --password-stdin` and `echo TOKEN > /mnt/user/appdata/nerdflix/ghcr_token` (lets Settings > Remote show "update available"). Install `deploy/update.sh`, and schedule it, e.g. `echo '0 4 * * * sh /boot/config/hmp/update.sh' > /boot/config/plugins/hmp-update.cron && update_cron`. Pushing a `v*` tag publishes the image and a GitHub Release.
- **Updating:** `git pull`, then Compose Up with **rebuild** (`docker compose up -d --build` (or pull a published image, see `release.md`)).

## Trash, guest libraries and requests

Deleting a title moves its file and subtitles to `.nerdflix-trash` in the same library folder. The server erases them after 30 days. Restore them, or free the space sooner, in **Settings → My libraries → Trash**. The media folder must be writable, as for any deletion.

In **Settings → Account & profiles**, choose **Libraries** next to a profile to pick what it can see. Viewers ask for missing titles in **More → Requests**. The admin approves or declines there. Nerdflix does not download anything.

# Build from the repo root: docker build -f server/Dockerfile .   (the web client is baked in at /web)
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg rclone fuse3 cdparanoia mesa-va-drivers && rm -rf /var/lib/apt/lists/*
# cloudflared, so an admin can start a public tunnel from Settings (Remote access).
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates  && curl -fsSL -o /usr/local/bin/cloudflared "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$(dpkg --print-architecture)"  && chmod +x /usr/local/bin/cloudflared && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
# tailscale + tailscaled (userspace networking, no extra privileges), so an admin can join a tailnet from Settings.
COPY --from=tailscale/tailscale:stable /usr/local/bin/tailscale /usr/local/bin/tailscaled /usr/local/bin/
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/ .
COPY web /web
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
ENV WEB_DIR=/web
# The data volume (database, artwork cache, HLS scratch) must be writable by the unprivileged user.
RUN mkdir -p /data /remotes && chown node:node /data /remotes
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["npx", "tsx", "src/index.ts"]

FROM --platform=$BUILDPLATFORM rust:1-bookworm AS build
WORKDIR /build
ARG BUILDARCH TARGETARCH
RUN if [ "$BUILDARCH" != "$TARGETARCH" ]; then \
      case "$TARGETARCH" in arm64) triple=aarch64-linux-gnu ;; amd64) triple=x86_64-linux-gnu ;; *) exit 1 ;; esac; \
      apt-get update && apt-get install -y --no-install-recommends gcc-$triple libc6-dev-${TARGETARCH}-cross && \
      rustup target add ${triple%%-*}-unknown-linux-gnu && echo "$triple" > /build/triple; \
    fi
COPY server-rust/Cargo.toml server-rust/Cargo.lock ./
COPY server-rust/src/ src/
COPY rust-client/Cargo.toml /rust-client/Cargo.toml
COPY rust-client/src/ /rust-client/src/
COPY library-core/Cargo.toml /library-core/Cargo.toml
COPY library-core/src/ /library-core/src/
COPY web/shared/home.json /web/shared/home.json
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/build/target,id=nerdflix-rust-${TARGETARCH} \
    if [ "$BUILDARCH" = "$TARGETARCH" ]; then \
      cargo build --release --locked && cp target/release/nerdflix-server /build/server; \
    else \
      triple=$(cat /build/triple) && target=${triple%%-*}-unknown-linux-gnu && \
      cargo build --release --locked --target "$target" --config "target.$target.linker=\"$triple-gcc\"" && \
      cp target/$target/release/nerdflix-server /build/server; \
    fi

FROM tailscale/tailscale:stable AS tailscale

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg rclone fuse3 cdparanoia mesa-va-drivers \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL -o /usr/local/bin/cloudflared "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$(dpkg --print-architecture)" \
    && chmod +x /usr/local/bin/cloudflared \
    && mkdir -p /data /remotes \
    && chown 1000:1000 /data /remotes
# fusermount looks up the current UID in /etc/passwd even for read-only mounts.
RUN groupadd --gid 1000 nerdflix && useradd --uid 1000 --gid 1000 --home-dir /data --no-create-home --shell /usr/sbin/nologin nerdflix
ENV HOME=/data
COPY --from=build /build/server /usr/local/bin/nerdflix-server
COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscaled /usr/local/bin/
COPY web/ /web/
ARG APP_VERSION=dev
ENV BIND=0.0.0.0 PORT=8080 DB_PATH=/data/library.db DATA_DIR=/data WEB_DIR=/web MEDIA_ROOT=/media APP_VERSION=$APP_VERSION
USER 1000:1000
EXPOSE 8080 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["curl", "--fail", "--silent", "http://127.0.0.1:8080/api/health"]
ENTRYPOINT ["/usr/local/bin/nerdflix-server"]

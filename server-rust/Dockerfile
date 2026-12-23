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
FROM fosrl/newt:1.20.1@sha256:03561e3f3d10b94ee7839318ae46e5acf8b4431550ea1d0e15666ab60caa2e43 AS newt

FROM debian:bookworm-slim
ARG TARGETARCH
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg rclone fuse3 cdparanoia mesa-va-drivers python3 \
    && if [ "$TARGETARCH" = "amd64" ]; then apt-get install -y --no-install-recommends intel-media-va-driver i965-va-driver; fi \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL -o /usr/local/bin/cloudflared "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$(dpkg --print-architecture)" \
    && chmod +x /usr/local/bin/cloudflared \
    && mkdir -p /data /remotes \
    && chown 1000:1000 /data /remotes
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) hash=e88c1d090740373fc606c1bafd81d9a5eadc642cce5667616e20e9d7a444f51c ;; \
      arm64) hash=370e00bd2167960d1ecd1c3c1439715bbaa94a0a110a2040468670c9af6021b6 ;; \
      arm) hash=19bbc5571f8f7a00e35f6f0d653201f25de2ce1a25659e4a45fb9e00929c954c ;; \
      *) exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_linux_${TARGETARCH}.tar.gz" -o /tmp/wireproxy.tar.gz; \
    printf '%s  /tmp/wireproxy.tar.gz\n' "$hash" | sha256sum -c -; \
    tar -xzf /tmp/wireproxy.tar.gz -C /usr/local/bin wireproxy; \
    rm /tmp/wireproxy.tar.gz
# fusermount looks up the current UID in /etc/passwd even for read-only mounts.
RUN groupadd --gid 1000 nerdflix && useradd --uid 1000 --gid 1000 --home-dir /data --no-create-home --shell /usr/sbin/nologin nerdflix
ENV HOME=/data NEWT_SYSTEM_SUBSTRATE=CONTAINER
COPY --from=build /build/server /usr/local/bin/nerdflix-server
COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscaled /usr/local/bin/
COPY --from=newt /usr/local/bin/newt /usr/local/bin/newt
COPY web/ /web/
# Where this image's own release keeps the app installers. Empty: publish them by hand.
ARG APP_RELEASE_URL=
ARG APP_VERSION=dev
ENV APP_RELEASE_URL=$APP_RELEASE_URL BIND=0.0.0.0 PORT=8080 DB_PATH=/data/library.db DATA_DIR=/data WEB_DIR=/web MEDIA_ROOT=/media APP_VERSION=$APP_VERSION
USER 1000:1000
EXPOSE 8080 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["curl", "--fail", "--silent", "http://127.0.0.1:8080/api/health"]
ENTRYPOINT ["/usr/local/bin/nerdflix-server"]

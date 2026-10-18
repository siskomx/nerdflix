# Releasing and running a published image

- **CI** (`.github/workflows/ci.yml`): type-check and `npm test` on every push and pull request.
- **Release** (`.github/workflows/release.yml`): push a tag such as `v0.1.0` and GitHub builds `ghcr.io/<owner>/<repo>-server:0.1.0` and `:latest` for amd64 and arm64. The web client is baked into the image.
- **Use it:** in `.env` set `HMP_IMAGE=ghcr.io/<owner>/<repo>-server:0.1.0`, then `docker compose pull server && docker compose up -d`. Without `HMP_IMAGE`, `docker compose up -d --build` builds from the checkout as before.
- The compose file still mounts `./web` over the baked copy; remove that line when running purely from the published image (for example on Unraid without the repo).
- Not run on GitHub yet: the workflows have never executed.

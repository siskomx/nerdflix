#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "Usage: rust-stage-image.sh IMAGE ARCHITECTURE OUTPUT_DIRECTORY" >&2
  exit 2
fi

image=$1
arch=$2
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
parent=$(dirname -- "$3")
output="$parent/$(basename -- "$3")"
if [[ "$arch" != amd64 && "$arch" != arm64 ]]; then
  echo "Expected amd64 or arm64, got $arch" >&2
  exit 2
fi
format='{{.Id}} {{.Os}}/{{.Architecture}} {{json .RootFS.Layers}}'
manifest=$(docker image inspect --format "$format" "$image")
read -r _ platform _ <<< "$manifest"
if [[ "$platform" != "linux/$arch" ]]; then
  echo "Expected linux/$arch, got $platform for $image" >&2
  exit 1
fi
if [[ -e "$output" || -L "$output" ]]; then
  if [[ ! -d "$output" || -L "$output" || -n "$(ls -A -- "$output")" ]]; then
    echo "Archive output must be a new or empty directory: $output" >&2
    exit 1
  fi
fi

archive="nerdflix-server-rust-$arch.tar.gz"
mkdir -p -- "$parent"
# Publish the whole directory after validation so an interrupted save cannot leave a candidate behind.
pending=$(mktemp -d "$parent/.nerdflix-stage.XXXXXXXX")
cleanup() {
  if [[ -d "$pending" ]]; then
    rm -f -- "$pending/$archive" "$pending/image.txt" "$pending/SHA256SUMS"
    rmdir -- "$pending"
  fi
}
trap cleanup EXIT
docker image save "$image" | gzip -n > "$pending/$archive"
if [[ "$(docker image inspect --format "$format" "$image")" != "$manifest" ]]; then
  echo "Image identity changed while saving $image" >&2
  exit 1
fi
printf '%s\n' "$manifest" > "$pending/image.txt"
(
  cd -- "$pending"
  gzip -t "$archive"
  node "$script_dir/rust-verify-image-archive.mjs" "$archive" "$manifest"
  sha256sum "$archive" image.txt > SHA256SUMS
  sha256sum -c SHA256SUMS
)
mv -T -- "$pending" "$output"
# Flush the archive and the published directory before reporting success.
sync -f -- "$parent"

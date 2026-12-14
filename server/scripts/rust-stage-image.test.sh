#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
stage="$script_dir/rust-stage-image.sh"
temp_root=$(cd -- "${TMPDIR:-/tmp}" && pwd -P)
fixture=$(mktemp -d "$temp_root/nerdflix-stage-test.XXXXXXXX")
trap 'case "$fixture" in "$temp_root"/nerdflix-stage-test.*) rm -rf -- "$fixture" ;; esac' EXIT

mkdir -p -- "$fixture/bin" "$fixture/empty output" "$fixture/preserved" "$fixture/oci/blobs/sha256" "$fixture/replacement" "$fixture/missing-layer"
printf 'prior artifact\n' > "$fixture/preserved/image.txt"
make_config() {
  local dir=$1 label=$2 config_id
  printf '{"os":"linux","architecture":"amd64","rootfs":{"type":"layers","diff_ids":[]},"config":{"Labels":{"fixture":"%s"}}}\n' "$label" > "$dir/config.json"
  read -r config_id _ < <(sha256sum "$dir/config.json")
  mv "$dir/config.json" "$dir/$config_id.json"
  printf '[{"Config":"%s.json","RepoTags":["nerdflix-rust:fixture"],"Layers":[]}]\n' "$config_id" > "$dir/manifest.json"
  printf '%s\n' "$config_id"
}
classic=$(make_config "$fixture" original)
replacement=$(make_config "$fixture/replacement" replacement)
printf '{"os":"linux","architecture":"amd64","rootfs":{"type":"layers","diff_ids":["sha256:%s"]}}\n' "$classic" > "$fixture/missing-layer/config.json"
read -r missing_layer _ < <(sha256sum "$fixture/missing-layer/config.json")
mv "$fixture/missing-layer/config.json" "$fixture/missing-layer/$missing_layer.json"
printf '[{"Config":"%s.json","Layers":["fixture/layer.tar"]}]\n' "$missing_layer" > "$fixture/missing-layer/manifest.json"
cp "$fixture/$classic.json" "$fixture/oci/blobs/sha256/$classic"
printf '{"config":{"digest":"sha256:%s"},"layers":[]}\n' "$classic" > "$fixture/oci/descriptor.json"
read -r oci _ < <(sha256sum "$fixture/oci/descriptor.json")
mv "$fixture/oci/descriptor.json" "$fixture/oci/blobs/sha256/$oci"
printf '{"manifests":[{"digest":"sha256:%s","platform":{"os":"linux","architecture":"amd64"}}]}\n' "$oci" > "$fixture/oci/index.json"
printf '[{"Config":"blobs/sha256/%s","RepoTags":["nerdflix-rust:fixture"],"Layers":[]}]\n' "$classic" > "$fixture/oci/manifest.json"
export NERDFLIX_ARCHIVE_FIXTURE="$fixture"
export NERDFLIX_ARCHIVE_CLASSIC="$classic" NERDFLIX_ARCHIVE_OCI="$oci" NERDFLIX_ARCHIVE_REPLACEMENT="$replacement"
export NERDFLIX_ARCHIVE_MISSING_LAYER="$missing_layer"
export PATH="$fixture/bin:$PATH"
cat > "$fixture/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  "image inspect")
    id=$NERDFLIX_ARCHIVE_CLASSIC
    layers='[]'
    if [[ "${MOCK_SAVE:-}" == drift && -e "$NERDFLIX_ARCHIVE_FIXTURE/saved" ]]; then id=$NERDFLIX_ARCHIVE_REPLACEMENT; fi
    if [[ "${MOCK_SAVE:-}" == oci ]]; then id=$NERDFLIX_ARCHIVE_OCI; fi
    if [[ "${MOCK_SAVE:-}" == oci-wrong ]]; then id=$NERDFLIX_ARCHIVE_REPLACEMENT; fi
    if [[ "${MOCK_SAVE:-}" == layers ]]; then layers="[\"sha256:$id\"]"; fi
    if [[ "${MOCK_SAVE:-}" == missing-layer ]]; then
      layers="[\"sha256:$id\"]"
      id=$NERDFLIX_ARCHIVE_MISSING_LAYER
    fi
    printf 'sha256:%s linux/amd64 %s\n' "$id" "$layers"
    ;;
  "image save")
    case "${MOCK_SAVE:-}" in
      interrupted) printf 'partial image\n'; exit 9 ;;
      invalid) printf 'gzip-valid data without a Docker manifest\n' ;;
      drift)
        touch "$NERDFLIX_ARCHIVE_FIXTURE/saved"
        tar -C "$NERDFLIX_ARCHIVE_FIXTURE" -cf - manifest.json "$NERDFLIX_ARCHIVE_CLASSIC.json"
        ;;
      missing) tar -C "$NERDFLIX_ARCHIVE_FIXTURE" -cf - manifest.json ;;
      missing-layer) tar -C "$NERDFLIX_ARCHIVE_FIXTURE/missing-layer" -cf - manifest.json "$NERDFLIX_ARCHIVE_MISSING_LAYER.json" ;;
      replacement) tar -C "$NERDFLIX_ARCHIVE_FIXTURE/replacement" -cf - manifest.json "$NERDFLIX_ARCHIVE_REPLACEMENT.json" ;;
      oci|oci-wrong) tar -C "$NERDFLIX_ARCHIVE_FIXTURE/oci" -cf - manifest.json index.json blobs ;;
      *) tar -C "$NERDFLIX_ARCHIVE_FIXTURE" -cf - manifest.json "$NERDFLIX_ARCHIVE_CLASSIC.json" ;;
    esac
    ;;
  *) exit 7 ;;
esac
DOCKER
chmod +x "$fixture/bin/docker"

reject_incomplete() {
  local mode=$1 arch=$2 destination=$3
  if MOCK_SAVE="$mode" bash "$stage" nerdflix-rust:fixture "$arch" "$destination"; then
    echo "Staging unexpectedly succeeded for $mode" >&2
    exit 1
  fi
  test ! -e "$destination"
  if compgen -G "$fixture/.nerdflix-stage.*" > /dev/null; then
    echo "Incomplete staging directory was not cleaned up" >&2
    exit 1
  fi
}

reject_incomplete interrupted amd64 "$fixture/retry"
reject_incomplete invalid amd64 "$fixture/invalid"
reject_incomplete drift amd64 "$fixture/drift"
reject_incomplete missing amd64 "$fixture/missing"
reject_incomplete replacement amd64 "$fixture/swapped-image"
reject_incomplete layers amd64 "$fixture/layers"
reject_incomplete missing-layer amd64 "$fixture/missing-layer-output"
reject_incomplete oci-wrong amd64 "$fixture/oci-wrong"
reject_incomplete normal arm64 "$fixture/wrong-platform"
if bash "$stage" nerdflix-rust:fixture amd64 "$fixture/preserved"; then exit 1; fi
test "$(cat "$fixture/preserved/image.txt")" = 'prior artifact'

bash "$stage" nerdflix-rust:fixture amd64 "$fixture/retry"
bash "$stage" nerdflix-rust:fixture amd64 "$fixture/empty output/"
MOCK_SAVE=oci bash "$stage" nerdflix-rust:fixture amd64 "$fixture/oci-verified"
(
  cd -- "$fixture/empty output"
  sha256sum -c SHA256SUMS
  tar -xOzf nerdflix-server-rust-amd64.tar.gz manifest.json | cmp - "$fixture/manifest.json"
  grep -Fx "sha256:$classic linux/amd64 []" image.txt
)

real_sync=$(command -v sync)
mkdir -p -- "$fixture/sync-bin"
cat > "$fixture/sync-bin/sync" <<'SYNC'
#!/usr/bin/env bash
set -euo pipefail
test "$#" = 3
test "$1" = -f && test "$2" = -- && test "$3" = "$NERDFLIX_ARCHIVE_FIXTURE"
(
  cd -- "$3/durable"
  sha256sum -c SHA256SUMS
)
"$NERDFLIX_ARCHIVE_REAL_SYNC" "$@"
touch "$3/sync-completed"
SYNC
chmod +x "$fixture/sync-bin/sync"
NERDFLIX_ARCHIVE_REAL_SYNC="$real_sync" PATH="$fixture/sync-bin:$PATH" \
  bash "$stage" nerdflix-rust:fixture amd64 "$fixture/durable"
test -f "$fixture/sync-completed"

bash "$stage" nerdflix-rust:fixture amd64 "$fixture/concurrent" &
first=$!
bash "$stage" nerdflix-rust:fixture amd64 "$fixture/concurrent" &
second=$!
first_status=0
second_status=0
wait "$first" || first_status=$?
wait "$second" || second_status=$?
test "$first_status" != "$second_status"
(cd -- "$fixture/concurrent" && sha256sum -c SHA256SUMS)
if compgen -G "$fixture/.nerdflix-stage.*" > /dev/null; then exit 1; fi

echo 'Archive staging verified classic and OCI identities, rejected invalid saves and preserved complete candidates.'

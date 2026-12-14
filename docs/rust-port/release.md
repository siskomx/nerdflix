# Rust server release checklist

The default image remains TypeScript. Use a new image tag for the candidate and keep a copy of the exact previous image. Run from the repository root. These shell examples use POSIX syntax. No real account, tunnel or media share is needed for verification.

## Build and test

Install the dependencies in [the setup guide](../../server-rust/README.md). Run the native checks there first. For Docker use an engine with Linux containers. For an ARM64 target on AMD64, enable the buildx ARM64 emulator. The Dockerfile cross-compiles the server with the native builder. Package installation in the target stage still needs support for that architecture.

```sh
docker build -f server/Dockerfile -t nerdflix-node:previous .
docker build -f server-rust/Dockerfile -t nerdflix-rust:candidate .
docker buildx build --platform linux/arm64 --load -f server-rust/Dockerfile -t nerdflix-rust:arm64-candidate .
export NERDFLIX_NODE_IMAGE=nerdflix-node:previous
export NERDFLIX_TEST_IMAGE=nerdflix-rust:candidate
node server/scripts/rust-replay.mjs
node server/scripts/rust-rollback.mjs
node server/scripts/rust-backup.mjs
node server/scripts/rust-recording-stop.mjs
NERDFLIX_TEST_FUSE=1 NERDFLIX_TEST_ROUNDS=30 node server/scripts/rust-load.mjs
docker run --rm -i --network none --entrypoint sh "$NERDFLIX_TEST_IMAGE" < server/scripts/rust-providers.sh
NERDFLIX_TEST_IMAGE=nerdflix-rust:arm64-candidate node server/scripts/rust-replay.mjs
NERDFLIX_TEST_IMAGE=nerdflix-rust:arm64-candidate node server/scripts/rust-recording-stop.mjs
NERDFLIX_TEST_IMAGE=nerdflix-rust:arm64-candidate node server/scripts/rust-rollback.mjs
```

The FUSE check grants the disposable container the mount privileges used by the existing Compose file. It serves generated files over WebDAV on the container loopback interface, pauses that provider during a cold FUSE read, and checks concurrent local playback, scanning with cached directory metadata, catalog access and byte recovery after the provider resumes. The provider script runs without external networking, uses a throwaway certificate and simulates both provider CLIs. Replay uses Rust Anything 5.3.1. The scripts delete only their generated fixtures, containers and trial volumes. Keep their exit codes and logs for the release record.

For the browser journey install Chrome and use an isolated copy of Playwright Core. The test signs into an ephemeral instance with a synthetic credential. It tests play, seek, saved position after reload, resume and logout. It also verifies that a shell refresh retains offline downloads, renews a rejected signed download URL and plays the cached copy offline. Clear the test image variable before running the native encoder check. Name only an encoder actually installed on the test machine.

```sh
browser=$(mktemp -d)
npm install --ignore-scripts --no-audit --no-fund --prefix "$browser" playwright-core@1.66.0
NODE_PATH="$browser/node_modules" NERDFLIX_TEST_WEB=only node server/scripts/rust-load.mjs
unset NERDFLIX_TEST_IMAGE
NERDFLIX_TEST_ENCODER=h264_qsv node server/scripts/rust-load.mjs
```

## Manual candidate artifacts

Run the CI workflow with stage_candidates enabled after the workflow is available on the default branch. The manual path uploads nerdflix-candidate-rust-amd64 and nerdflix-candidate-rust-arm64 as compressed Docker archives, and nerdflix-candidate-desktop-windows as the tested NSIS executable. Both architecture jobs run the Chrome playback and signed PDF checks against the packaged server. The ARM64 job waits for the AMD64 gate, then runs on the native `ubuntu-24.04-arm` runner. Before staging the image it runs the full paired suite against the packaged Rust binary and bundled FFmpeg, Rust Anything replay, WebDAV, restart and rollback. The Windows bundle comes from the existing WebView2 smoke job and includes a checksum with the installer. The tag-driven release workflow remains the production publishing path. [GitHub manual workflow requirements](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onworkflow_dispatch) [GitHub-hosted runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)

For either server archive, check SHA256SUMS before running docker image load -i on the archive. Compare the loaded tag's image ID, platform and filesystem layers to image.txt. On Windows use Get-FileHash -Algorithm SHA256 on the installer and compare its value to SHA256SUMS. Use a new or empty output directory to stage an already verified Linux image locally. The staging script checks the compressed archive and verifies that the saved config matches the recorded image identity, platform and filesystem layer IDs. It confirms the referenced layer files are present and follows the OCI descriptor when the engine records that digest as the image ID.

```sh
bash server/scripts/rust-stage-image.sh nerdflix-rust:candidate amd64 ./candidate-amd64
node server/scripts/rust-verify-image-archive.mjs ./candidate-amd64/nerdflix-server-rust-amd64.tar.gz "$(cat ./candidate-amd64/image.txt)"
```

## December 12 local rehearsal record

| Artifact | Architecture | Verified local image ID |
| --- | --- | --- |
| nerdflix-rust:sol-s6-59a4-r2 | Linux AMD64 | sha256:b4c898bc7f2358970fcd4bd7e1285255e4d9faafa801a3ac5ab6be328d7faed3 |
| nerdflix-rust:sol-s6-arm64-59a4-r2 | Linux ARM64, emulated on AMD64 | sha256:02116336903a67d9175ed377c0a08df6d2eaf70c4da1dbe5dc3dbbf3cbc3ad88 |
| nerdflix-node:sol-s6-59a4-r2 | Linux AMD64 TypeScript reference for the rehearsal | sha256:58f4448c19da68b5bcfe236e51b36a278df306277b0d6ec5144ec4517c9a6a9c |

Both candidate images passed all 50 Rust Anything cases on each prefix and the disposable-volume rollback. AMD64 passed a disposable Compose override with Docker health and versioned Home, the 30-round playback and scan soak, restart, FUSE remount, simulated provider scripts and the Chrome playback journey. The ARM64 retry passed a three-round playback and restart check under emulation. The first concurrent browser and ARM64 load attempts timed out. Both isolated retries passed. These are local image IDs. Record platform manifests and a registry digest for any future approved publication.

The offline web changes were rebuilt into separate local candidates. Their backend and runtime layers match the corresponding r2 images. The exact web packages passed Chrome, including worker upgrade, stale download renewal, profile isolation and playback with networking disabled. AMD64 passed three additional playback and scan rounds and emulated ARM64 passed one. Both exact images passed the disposable-volume rollback against the r3 TypeScript reference.

| Artifact | Architecture | Verified local image ID |
| --- | --- | --- |
| nerdflix-rust:sol-s6-offline-amd64-59a4 | Linux AMD64 | sha256:9c5850c1a24f5e3394c22964000f665176485dd90521e65e33479a61a68c26eb |
| nerdflix-rust:sol-s6-offline-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:50493b57176635d7259c527b6d49c4e7a3895d973248a3dfc837ebe4129fec61 |

The reader follow-up changed the web layer again. Both exact follow-up images passed Chrome photo and comic link renewal, the existing offline download checks, and one playback and scan round with restart. Earlier rollback results in this record use the preceding packages, which share the same backend layers.

| Artifact | Architecture | Verified local image ID |
| --- | --- | --- |
| nerdflix-rust:sol-s6-readers-amd64-59a4 | Linux AMD64 | sha256:6d4dbb5b30f8b649c5a66a0bd5f77db6192c99f665b8cc48f841b920c653286b |
| nerdflix-rust:sol-s6-readers-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:ee7bf3ddcbdea5a76062533c063d8d900202030b796dbac8d17b9773b4f6baa1 |

The seek preview follow-up updated the web layer and retained the backend layers from the reader candidates. Chrome passed signed seek-sheet renewal, photo and comic renewal, and offline download retention on both exact packages. Each package also passed a playback and scan round with restart.

| Artifact | Architecture | Verified local image ID |
| --- | --- | --- |
| nerdflix-rust:sol-s6-seek-amd64-59a4 | Linux AMD64 | sha256:477a31cc103496273cbd92d48633207e6b62a42757a1d1922d45e8cb83fe7271 |
| nerdflix-rust:sol-s6-seek-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:38fc56c251be76c1625a0e5b7dd006aea6ae8860a5f3db97faed2247a3572908 |

The web podcast follow-up passed Chrome, including a real rejected episode signature, renewal, resume with generated enclosure audio and abort on episode switch. Both exact packages also passed a playback and scan round with restart.

| Artifact | Architecture | Verified local image ID |
| --- | --- | --- |
| nerdflix-rust:sol-s6-podcast-amd64-59a4 | Linux AMD64 | sha256:1d70ee86278d60866f7ce703fd56d440c51f6b7fe24978fce274dcb926e5f0c0 |
| nerdflix-rust:sol-s6-podcast-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:e4be145cbe48c83bfb9ff5e92fefd085204139dc66e1df878e58c744553cdfba |

The ROM follow-up passed Chrome checks for both loader handoffs, renewed signed resources and stored game state on both exact packages. One playback and scan round with restart passed per architecture. The backend and runtime layers match the podcast candidates. Actual EmulatorJS checks used a separate loopback fixture.

| Artifact | Architecture | Verified local image ID |
| --- | --- | --- |
| nerdflix-rust:sol-s6-rom-amd64-59a4 | Linux AMD64 | sha256:6aaf015fb5dbed65fcf893c1ccf487c0473f2839827a72219dc2378083d3888d |
| nerdflix-rust:sol-s6-rom-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:44773bc6d85ca7db20eb70af7e50495050db3964130563f95a7c4d660d1c2ffe |
| nerdflix-rust:sol-s6-saves-amd64-59a4 | Linux AMD64 | sha256:ab12af95a5c28e027d5a0c0488de9843aee8b8ebe5dff23bf2a1aa75d5adb905 |
| nerdflix-rust:sol-s6-saves-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:9ca5cc5d7e6c31c606ed84237186b9f2b4d9abb179c8eaf6be24535634d48916 |
| nerdflix-rust:sol-s6-feed-amd64-59a4 | Linux AMD64 | sha256:02128dbc6fe3688bcb6d1a7529fec0f80d81c0eb354d561ff6339e655474291b |
| nerdflix-rust:sol-s6-feed-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:7d5ab9e16f723e875527b9d617697f82941d94c6be3f85ed1a1f3f35ba351c3f |
| nerdflix-rust:sol-s6-pgs-amd64-59a4 | Linux AMD64 | sha256:7797e63caaf393af18c322be0df8087882c7dec872734d135f3273f02693d234 |
| nerdflix-rust:sol-s6-pgs-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:fd374f7cbce9fda8957e1f0397e76784837c34bf4bc86af8575cd9c6d7ce1fe6 |
| nerdflix-rust:sol-s6-progress-amd64-59a4 | Linux AMD64 | sha256:1cd033ef5cdfa2c3801ef406228533482a877395fd8ca1ab9a17af7db39d6f44 |
| nerdflix-rust:sol-s6-progress-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:8795896cfca85b4426ef14a1c9efc713f6b1ef535cf0bafc61611e769b1b8d2c |
| nerdflix-rust:sol-s6-hooks-r2-amd64-59a4 | Linux AMD64 | sha256:b00f84a9fb0c144a2c73f21d3bad979c4383f9f1b76c85085179d7d2d52b327e |
| nerdflix-rust:sol-s6-hooks-r2-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:6d6c6350ee287e1e44ad42d3af79ae842d5347cb88d0ab0d4ca377dff73a8ecd |
| nerdflix-rust:sol-s6-watchlist-amd64-59a4 | Linux AMD64 | sha256:c4ccd2aeea405cf6997321a7ac4dcfa8d85ab8af8bd6bc40e49409f4e7ad4cc6 |
| nerdflix-rust:sol-s6-watchlist-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:223be4a883ed4b2a610d0fc6a349a6a8394e2cda8206310245a1dd38b0a04ad4 |
| nerdflix-rust:sol-s6-media-meta-amd64-59a4 | Linux AMD64 | sha256:56686e855e5c257d9f233da7ea2b6e6b05344116ef0c8f18409404d8b579f016 |
| nerdflix-rust:sol-s6-media-meta-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:b2ade98600dfa5bec6bb46721549f91f4397c73321813317db41f20cef28c891 |
| nerdflix-rust:sol-s6-pgs-cancel-amd64-59a4 | Linux AMD64 | sha256:36cbe09b7854b7b1ff1a01fa4e2e2a8632943ff28244a782856a7524d14da375 |
| nerdflix-rust:sol-s6-pgs-cancel-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:430bbbf0364c1eee18db614b8c651ea388600d5a7aef22888ed9dd6280c4f8b7 |
| nerdflix-rust:sol-s6-pgs-retry-amd64-59a4 | Linux AMD64 | sha256:72190e267fa82400d6b89deed662546428f21a26cefdc18674512fc78aa31432 |
| nerdflix-rust:sol-s6-pgs-retry-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:3ba83a5effe8e70a098f73cd23c815310c0b5fe01ab8a5b7f3dd2d7710568a8e |
| nerdflix-rust:sol-s6-byte-ranges-amd64-59a4 | Linux AMD64 | sha256:cc82cfd8d5d56a6dfc8feb3ddaf98280bb342f18767266c7f1f8e94aa3e5da2a |
| nerdflix-rust:sol-s6-byte-ranges-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:d327e74c9ddfea0803c997861cfad64827c90c6a4f9f9613cc4cec633045d8c7 |
| nerdflix-rust:sol-s6-metadata-refresh-amd64-59a4 | Linux AMD64 | sha256:298d7b68d9639e0d67490ccfc4e92a6fef01a06170d3cac47b37f8f9599a22a5 |
| nerdflix-rust:sol-s6-metadata-refresh-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:884a8f2e2ad6510a04f8a08229fcad0ec718cfb892cb1f2f6b1e083d396b4b39 |
| nerdflix-rust:sol-s6-web-cast-amd64-59a4 | Linux AMD64 | sha256:96c2944d09f46243b4d5e8cd33618ea9f10fb015d069f8a2d2238912c604d68a |
| nerdflix-rust:sol-s6-web-cast-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:3f8151e5ab66c182eae6885903ed645b0177aadd928409be9c98b58eef792762 |

The native upload candidate is Nerdflix Desktop Preview 0.1.0 x64. Its separately staged 4,158,840-byte NSIS installer has SHA-256 9957067d41e37cc048f35aa33e81c3601f75ca321be612165bfbe74d1d82c5c0. Its extracted executable passed the full packaged WebView2 smoke, including native picker dismissal and a successful retry against Rust. The retry uploaded identical bytes and indexed the movie. The exact NSIS installer and preserved Electron reference both passed installation, launch and removal in network-disabled Windows Sandbox. The repeat comparison used three fresh-profile launches and five renderer-bearing samples per launch. The raw sandbox-benchmark.json is staged beside the installer. See the [verification ledger](progress.md) for timing, working sets and the shared WebView2 exclusion. The same exact installer also passed isolated Windows playback and sharing power request checks, including release after Stop sharing. The raw power log and process result are staged beside the installer.

The rebuilt status text candidate is Nerdflix Desktop Preview 0.1.0 x64. Its 4,161,859-byte NSIS installer has SHA-256 075c4e2c9d80a6d58b46b30d874e9d84a99b376c5904bc06fb09d274ed1157a3. The executable extracted from the installer passed the packaged WebView2 smoke. The exact staged installer passed installation, loopback launch and removal in network-disabled Windows Sandbox. That earlier trial left the isolated playback power request check open.

The navigation update candidate is Nerdflix Desktop Preview 0.1.0 x64. Its separately staged 4,164,114-byte NSIS installer has SHA-256 55bf0cbd0bd56d6ef42b98d4ff8f3d1867d80274f29bb98b9484e1c53323d2e1. It passed the packaged WebView2 smoke and installation, launch and removal in a network-disabled Windows Sandbox.

The previous 4,153,409-byte Windows preview installer remains available with SHA-256 c9567b9c93a24de6a5a0d37d12648a28e5fb5b07f05c3a65d0ec6098a7962157. Its packaged WebView2 smoke and network-disabled Windows Sandbox installation, launch and removal passed. See [desktop acceptance](desktop.md) for the remaining device and update-channel checks.

The additional TypeScript regression image nerdflix-node:sol-s6-59a4-r3 has local AMD64 ID sha256:68140a1584842c350a546d31e82d3a8ec5d918a54edf5e01fbfe13a4d73aee6e. It derives from the recorded r2 image and replaces only the two TypeScript DVR source files. It passed a network-disabled recording regression and disposable rollback against the recorded AMD64 Rust image. The original r2 image remains the reference for the earlier rehearsal.

Before approval, keep the current TypeScript service and existing Electron distribution. Use the deployment's exact saved TypeScript image for a real rollback. Schedule any required physical ARM64, tuner, NAS-stall, Android, provider and offsite acceptance in isolated staging. Keep the switch blocked while required retention, playback, device, storage or restore checks are open. See the [verification ledger](progress.md) and [coverage map](coverage.md).

### December 13 backup recovery candidate

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-backup-destinations-amd64-59a4 | Linux AMD64 | sha256:fd8ffe40829afefeb45376ab919b2435e99e4d0784eb2eac271415f55b0d0156 | 4c30d43e89ed35466c5b6fa84672b94092e350eade2433df40c0cd506fe58e42 |
| nerdflix-rust:sol-s6-backup-destinations-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:7913c86d70a68a0b86cee43e7b687e43327fff17e0587c84d95f55b243aefc09 | 9dbeea121269d40085bf6eb39009b2e2e86e597f60a22823400ed6207f3f420a |

Both packages passed API replay, playback, WebDAV recovery, restart and rollback. The AMD64 server binary passed the independent folder and HTTP PUT failure and restore fixture in a network-disabled Linux container. Both archives are in the local temporary directory nerdflix-stage-backup-destinations-59a4. SHA-256, gzip and Docker reload passed for both archives. Offsite storage acceptance requires authorized staging.

### December 13 private ebook library candidate

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s1-private-book-amd64-59a4 | Linux AMD64 | sha256:7c797511d0afba942ad7acf236436b68d47d2c86d7e5c743daba2e70ffc5e774 | 76e2d5f4f75f347cf19c56c8b5be6deef7dd20822761daea51ab9dfe24cfcfc2 |
| nerdflix-rust:sol-s1-private-book-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:bc3dab6de6d113a208ad5ddf5006a477833c297e8f41137d08204be07feff7d4 | 96c0033fed198c469da9b714752934c46547f726ba4d9637ee280414e1591ccc |

Both packages passed API replay, playback, WebDAV recovery, restart and rollback. The network-disabled Linux paired fixture used the exact AMD64 server binary to verify the ebook privacy change. Both archives are in the local temporary directory nerdflix-stage-private-book-59a4. SHA-256 and gzip verification passed. The reloaded images retained their original IDs, architectures and filesystem layers.

### December 13 active sharing shutdown candidate

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-agent-shutdown-amd64-59a4 | Linux AMD64 | sha256:52c873dbe6248463c835bbf4963de0692a1e2d43325d0a04b43d67160d69072e | d03f9f4df04e8d7c6069d3842c6ad94e410e4810b88ce8a4d44bde39d66cdb13 |
| nerdflix-rust:sol-s6-agent-shutdown-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:44ea38bc9245661b21a3644f03133c90089dc4a3586b625812f530856163fc77 | e91d1303d5b46ab9dc92a0ecccc79f483ef752ac20a546fb4ea58c684f5c618b |

Both packages passed shutdown with active agent polling and relay requests, agent reconnect, HLS restart, WebDAV recovery, API replay and rollback. AMD64 also passed 30 concurrent playback and scan rounds. Their archives are in the local temporary directory nerdflix-stage-agent-shutdown-59a4. SHA-256 and gzip verification passed, and Docker reloaded both images with their original IDs, architectures and filesystem layers.

### December 13 DVR shutdown candidate

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-dvr-stop-amd64-59a4 | Linux AMD64 | sha256:be6077a838421fbf787575b97836600fa76cf29c807529fcfae196b89347be28 | f87383028b6783bd4fc9a584b8f9c0c46634b2d1d801d7ef7187bc3ca3c0c84c |
| nerdflix-rust:sol-s6-dvr-stop-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:5df514824b2e73b1e01258eb849f38f5f6719982128984aadfaadddd84fa4a0b | 58625132bb0df1c5a3297a5c855989e5c5ecf8a98c24a4a770f937f1983ccbd5 |

Both packages passed planned shutdown with active DVR, stalled capture cleanup, agent reconnect, HLS restart, WebDAV recovery, API replay and rollback. The archives are in the local temporary directory nerdflix-stage-dvr-stop-59a4. Both archives passed SHA-256 and gzip verification and reloaded with their original IDs, platforms and filesystem layers.

### December 13 DVR crash recovery candidate

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-dvr-recovery-r2-amd64-59a4 | Linux AMD64 | sha256:661bcbd9b58a7cdfd02e6463070ceebfdf5485125c65f50edf9d4f66e840be1e | cacd248e660649afc43639eacd7c23682c203d995c245529d7eee0cd23d91e99 |
| nerdflix-rust:sol-s6-dvr-recovery-r2-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:667708903f7948fddfbd5ad49dd3a3c93bba9bf0eaa51f12bc3983c0c6fbbb72 | 8aacb9d9dd9842483ff23d8ff8a866df895b4f3f0158d661c3cc267a3c62671f |

Both packages passed forced-stop DVR recovery, including ownership of partial files and preservation of finalized recordings and future bookings. They also passed agent and HLS restart, WebDAV recovery, API replay and rollback. Both archives are in the local temporary directory nerdflix-stage-dvr-recovery-59a4. SHA-256 and gzip verification passed. Docker reloaded both with their original IDs, platforms and filesystem layers.

### December 13 static web revalidation candidate

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-static-cache-amd64-59a4 | Linux AMD64 | sha256:53bb550e399ab6e1f60d5ec98644da033437571a5c8a580483e62378fb7b3bd9 | 18aa6bb252eeafc6c362f65fb6abffbf5a8e4a21f9849a8d5146f61c41527ad2 |
| nerdflix-rust:sol-s6-static-cache-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:1e2501bc5ead32b1ea9bcce887d59c8b62b6c705f33ba81e5983067e8be108fe | 513852e6ea4192358ddade95bfad13537e564bca83433c37659593cc3c9fea5c |

Both exact packages passed conditional GET and HEAD on the bundled web client, independent API replay, recording recovery, playback and sharing restart, WebDAV recovery, the isolated provider fixture and TypeScript rollback. The AMD64 binary and web assets passed the 611-response network-disabled paired fixture. Chrome passed playback, signed-link renewal and offline worker upgrade against the AMD64 image. Both archives are in the local temporary directory nerdflix-stage-static-cache-59a4. SHA-256 and gzip verification passed. Docker reloaded both with their original IDs, platforms and filesystem layers.

### December 13 static request preconditions candidate

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-static-preconditions-amd64-59a4 | Linux AMD64 | sha256:ce3276f5a029fb96076711002ba2a8ccfe4840b4a0ddcdb5ca3dbdc424de066f | c0dfb99e7fc02e9e922b0f17f10aca0cdf092e3b565bfdad5128c90f319dad46 |
| nerdflix-rust:sol-s6-static-preconditions-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:5e147d9262c551421a44f8db02d8b6c62c23f8ec015e284bbccd5bb4bf836add | b5d47f96bf7d355e9dfb8fe9001637542fbb48e41aeb43e98ffd2dd2a5a4a747 |

Both exact packages passed stale and current static validators with networking disabled, independent API replay, playback and sharing restart, DVR shutdown and crash recovery, WebDAV/FUSE stall recovery, simulated provider restart and TypeScript rollback. The AMD64 server and web assets passed the network-disabled 639-response paired fixture and packaged Chrome playback, signed-link renewal and offline worker upgrade. The archives are in the local temporary directory nerdflix-stage-static-preconditions-59a4. SHA-256 and gzip verification passed. Docker reloaded both with their original IDs, platforms and filesystem layers.

### December 13 static response candidate

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-static-wire-amd64-59a4 | Linux AMD64 | sha256:e17010533c67ab5a9a5bea05cd27a4b6be8fe8d10286b1e9d8ab9dd8d3326749 | a11ea79785011f1089c9ed90bcc85ae65350a0eae8dc01d38c88c14b27679cb2 |
| nerdflix-rust:sol-s6-static-wire-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:3cca2a0dc30753905f4fa21a7a605ae55c2e9c3f6a6898f76c85afcbe133548e | 07f5bf263a36fcaba4244a3a6124b3dd6ffdc6acb87689efce2e77e737127e12 |

Both exact packages passed static media type, cache and missing-route checks with networking disabled. Both passed independent API replay, TypeScript rollback, DVR recovery, playback and sharing restart, WebDAV/FUSE recovery and simulated provider restart. The AMD64 server and web assets passed the 702-response paired fixture and packaged Chrome playback, signed-link renewal and offline worker upgrade. The archives are in the local temporary directory nerdflix-stage-static-wire-59a4. SHA-256 and gzip verification passed. Docker reloaded both with their original IDs, platforms and filesystem layers.

### December 13 handoff and agent HEAD candidate

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-head-poll-amd64-59a4 | Linux AMD64 | sha256:b31d8260b5465d1f407ae74867e247dc19f0537c1074a43f5f939651e1769a4e | 889e802cac244176f60462b2d15a1d5dffabc4477c4f400faa23adfb3e94a665 |
| nerdflix-rust:sol-s6-head-poll-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:292c272cd5c20c9a2870f44729f81c1236648919246f9460a395c734db52a78e | 346c247163b36f66be176617405d698d8d18e5dacc46e23439610d51d9d0e370 |

Both exact packages passed HEAD handoff and agent presence checks with networking disabled. Both passed independent API replay, TypeScript rollback, DVR shutdown and crash recovery, agent and HLS restart, WebDAV/FUSE stall recovery and simulated provider restart. The packaged AMD64 server passed the 720-response replay with the updated TypeScript code and generated fixture media. The AMD64 Chrome run passed playback, signed-link renewal and offline worker upgrade. The archives are in the local temporary directory nerdflix-stage-head-poll-59a4. SHA-256 and gzip verification passed. Docker reloaded both with their original IDs, platforms and filesystem layers.

### HLS HEAD candidates · December 13, 2026

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-hls-head-amd64-59a4 | Linux AMD64 | sha256:9b6394cb194e22cfbe5beacd944b4e38bc1c7ea05ec4e6ad3efd574390683180 | 29e400dfffbcd3eeddf6dc6b3ec1739aaa88c350d1ab333e3dc7a2a0a6dd0d63 |
| nerdflix-rust:sol-s6-hls-head-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:0361aedcdc83af633bacecfe98ff1016efcfb0470a43a1a746232fced502c2ca | a5ace5db2378a4d182e17e75a76b255da5d30b7a98d9c611ac11bab82c4f5b0c |

Both packages preserved the HLS session eviction order on HEAD and passed independent API replay, TypeScript rollback, DVR shutdown and crash recovery, agent and playback restart, WebDAV/FUSE stall recovery and simulated provider restart. The AMD64 package released pending GET and HEAD playlist requests after cancellation while the provider was stalled. Its binary and web assets passed the network-disabled 724-response paired fixture. Chrome passed playback, signed-link renewal and offline worker upgrade against the AMD64 package. The archives are in the local temporary directory nerdflix-stage-hls-head-59a4. SHA-256 and gzip verification passed. Docker reloaded both with their original IDs, platforms and filesystem layers.

### Podcast audio HEAD candidates · December 13, 2026

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-podcast-head-amd64-59a4 | Linux AMD64 | sha256:c49c95705f7509a388d916bde03978aaebb687577c3ba9b4312a7d113ba10ab2 | f9c826646182c246c4142a3a9882bd40cf6262d2d8b52bfb025b3e392973216e |
| nerdflix-rust:sol-s6-podcast-head-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:c0efc105a0b90284ab6955ff35ca5921abbe21b19d8f037ff1ed46432ca7232f | 37b3483541ee6900e4ab23ba1f1a5a3b616525031a38aded19e1e10e09c42297 |

Both packages passed the independent API replay, TypeScript rollback, DVR shutdown and crash recovery, HLS restart, agent reconnect, WebDAV/FUSE stall recovery and simulated provider restart. The exact AMD64 binary and web assets passed the network-disabled 742-response paired fixture. The AMD64 package passed the disposable Compose health and Home layout checks and the Chrome playback, signed-link renewal and offline upgrade checks. The archives are in the local temporary directory nerdflix-stage-podcast-head-59a4. SHA-256 and gzip verification passed. Docker reloaded both with their original IDs, platforms and filesystem layers.

### WebVTT cache candidates · December 13, 2026

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-subtitle-cache-amd64-59a4 | Linux AMD64 | sha256:35b066b829d24a18e157401c38807e020c0fcc5139d8ab9148d953c2bcd19c2e | e52b405ec8ad5649ef5b76190d4bfc21884aa597e540c9503963e33c224a41c7 |
| nerdflix-rust:sol-s6-subtitle-cache-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:449f2fcbd5cfe72f653110eebe1de959f6b455e9bf6df9a54bf7bca72958e739 | 85df431a2548848b3270b7675247fcbe449a84f6d53c3507f935895ccd9b7365 |

Both exact packages reused cached WebVTT after restart, refreshed a replaced source, returned the matching HEAD length and served freshly extracted captions with an unwritable cache. Both passed independent API replay, TypeScript rollback, DVR shutdown and crash recovery, HLS restart, agent reconnect, WebDAV/FUSE recovery and simulated provider restart. The AMD64 binary and web assets passed the 752-response network-disabled paired fixture. Chrome passed playback, signed-link renewal and offline upgrade against the AMD64 package. Both archives are in the local temporary directory nerdflix-stage-subtitle-cache-59a4. SHA-256 and gzip verification passed. Docker reloaded both with their original IDs, platforms and filesystem layers.

### Signed audio artwork candidates · December 13, 2026

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-artwork-amd64-59a4 | Linux AMD64 | sha256:0372e18d594dd6b9c5d57c221593ae4f170b69bd93df58f52ce5ae7ab1a0b942 | 8b0679dfea5fd7dce987ca7d52b202a53f050c83fb3393f01d7feba1e34ed610 |
| nerdflix-rust:sol-s6-artwork-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:c60d03fb9aa6bf2c21c1360f6ac3b80407d66b74b6eab10603ad6076bc0db50a | 3b32a5b9cda5593f5b4a3d4d3176d4dbcfe282498bccf38d60f945959f3c7198 |

Both exact packages passed cold and warm artwork HEAD length, cache persistence after restart, unsigned-request denial, independent API replay, TypeScript rollback, recording recovery, HLS restart, agent reconnect, WebDAV/FUSE recovery and simulated provider restart. The AMD64 server and web assets passed the 776-response network-disabled paired fixture. Chrome passed playback, signed-link renewal and offline upgrade against the AMD64 package. Both archives are in the local temporary directory nerdflix-stage-artwork-59a4. SHA-256 and gzip verification passed. Docker reloaded both with their original image IDs, platforms and filesystem layers.

### Private album candidates · December 13, 2026

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-private-album-amd64-59a4 | Linux AMD64 | sha256:e9385b29c1be24219df83cc62f9012e515cfc34fb06568b515943f2a5e5cdf37 | 7c80a6186114081e1589b798746fcdf54cdafe13b53ee4747f8eab31989af527 |
| nerdflix-rust:sol-s6-private-album-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:9b76601d210407b715ea27851c7dab6aa5718355ba4929945b0ae24be357ac70 | c33ef66f791dd7d1a40ec012aac2cc52233e116805a70c68e931d530f9e37a97 |

Both exact packages preserved private album track order, served signed covers and denied artwork requests from an unrelated bearer profile. Both passed independent API replay, TypeScript rollback, recording recovery, HLS restart, agent reconnect and WebDAV/FUSE recovery. The AMD64 binary and web assets passed the 813-response paired fixture. Chrome passed playback, signed-link renewal and offline upgrade against the AMD64 package. The archives are in the local temporary directory nerdflix-stage-private-album-59a4. SHA-256 and gzip verification passed. Docker reloaded both with their original image IDs, platforms and filesystem layers.

### Derived file HEAD candidates · December 13, 2026

| Local tag | Platform | Image ID | Staged archive SHA-256 |
| --- | --- | --- | --- |
| nerdflix-rust:sol-s6-derived-head-amd64-59a4 | Linux AMD64 | sha256:709c29e013a5063c04feb4fab1bc34e982cc3bf94873fc2b63b8169679d142da | e4ace1e783c468afb142c15a9df211204ccc1b5557b712d014b6f13860c46e77 |
| nerdflix-rust:sol-s6-derived-head-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:e1686f1ba8c301b97f52e4cf75f5be07d14daeb1d185fa3f38cecf07906d428f | 2acae50eb953a3e43ea844bac9ff7caebf717d082e725c79be7a989a79077ab2 |

Both exact packages left the trickplay cache cold on HEAD, returned matching GET and HEAD lengths for signed derived files, and rejected cross-scope signatures and unavailable paths. Both also passed independent API replay, TypeScript rollback, DVR shutdown and crash recovery, HLS restart, agent reconnect, WebDAV/FUSE recovery and simulated provider restart. The AMD64 binary and web assets passed the 842-response network-disabled paired fixture. Chrome passed playback, signed-link renewal and offline upgrade against AMD64. The archives are in the local temporary directory nerdflix-stage-derived-head-59a4. SHA-256 and gzip verification passed. Docker reloaded both archives with their original image IDs, platforms and filesystem layers.

These same image IDs subsequently passed the signed photo, comic, EPUB and ROM HEAD smoke on both architectures. The updated TypeScript reference and packaged AMD64 server matched 872 responses in the network-disabled fixture, including rejection of missing assets, directory paths, unsupported ROM suffixes and a corrupt comic archive. The `reader-head` folder next to the archives contains the fixture and logs.

### EPUB resources candidates · December 13, 2026

| Local tag | Platform | Image ID | Staged archive SHA-256 | Compressed bytes |
| --- | --- | --- | --- | --- |
| nerdflix-rust:sol-s6-epub-59a4 | Linux AMD64 | sha256:0eea026c86353c055f4548f0646bce0872a8e8746577cba9e00ce3ad8df022fb | 07b5c5b7e4cf897d610370462fdf77b75bcad84b28f9b4a5f5c897f6ad208efe | 295,928,321 |
| nerdflix-rust:sol-s6-epub-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:12cf23b8bb59961a898bd2c828d17067a45b3d6012b6052b26723f1a1455754f | 4acb9d5537315eefc7f1912b58377a9dddb0d52f1b0631bb3caaae4dd3577961 | 273,994,725 |

Both packages passed network-disabled checks for signed EPUB stylesheets, fonts, narration and video media types, and PDF HEAD on both prefixes. Independent replay matched 50 responses per prefix on each architecture. TypeScript rollback, DVR shutdown and crash recovery, HLS restart, agent reconnect, WebDAV/FUSE recovery and simulated provider restarts passed on each image. The AMD64 binary and packaged web assets matched 913 responses against the TypeScript reference in the isolated Linux fixture. A subsequent TypeScript compatibility change exercised prefixed EPUB navigation against the same AMD64 image and expanded the paired run to 920 responses.

The archives and fixture logs are in the local temporary directory `nerdflix-stage-epub-59a4`. Gzip validation passed and Docker reloaded both archives with their original image IDs, architectures and filesystem layers.

### EPUB link renewal candidates · December 13, 2026

| Local tag | Platform | Image ID | Staged archive SHA-256 | Compressed bytes |
| --- | --- | --- | --- | --- |
| nerdflix-rust:sol-s6-epub-renew-amd64-59a4 | Linux AMD64 | sha256:cad1a71c3e7b1084676ab4cc713f636e80e694de645c5bf5904729cd111d2928 | e9dc755c9c766f524037ccc467d274b940199f026e660536561e901a2a32a02d | 295,929,651 |
| nerdflix-rust:sol-s6-epub-renew-arm64-59a4 | Linux ARM64, emulated on AMD64 | sha256:e90a135bc943a831c44684f7f449ce6ad2c34eb9907d0396936c39bfb55cffc3 | 8e1bfaae096ecd02a5c617f4dbd694d97c2546f845497f28aca2b816ca0f6818 | 273,995,015 |

The previous EPUB candidate backend layers are identical. Chrome against each rebuilt web package recovered from a rejected signature, reused the fresh link, kept the signed chapter resources working and cancelled an outstanding refresh when navigating away. Both packages also passed the independent 50-case replay on each API prefix, TypeScript rollback, DVR shutdown and crash recovery, HLS restart, agent reconnect, WebDAV/FUSE recovery and simulated provider restart. The paired Linux fixture with the exact AMD64 binary and web assets matched 920 responses against TypeScript. The packaged AMD64 Chrome regression also passed playback, resume, touch navigation, simulated Cast, signed media renewal and offline cache retention.

The archives and logs are in the local temporary directory `nerdflix-stage-epub-renew-59a4`. SHA-256 and gzip verification passed. Docker reloaded both original image IDs, architectures and filesystem layers. A later network-disabled rehearsal used the same candidate layers and added a test-only Node binary. Both packages shut down cleanly while an offsite snapshot PUT was awaiting acknowledgment, then retried the same snapshot and restored it successfully.

## December 13 exact worktree AMD64 image

The unmodified Rust Dockerfile built `nerdflix-rust:exact-amd64-59a4` with image ID `sha256:14fb85a5fa2182561567f9a39fcc78b28eac4ba332263d6114b80c7cd8f23a68` in a disposable Linux engine. The image passed Docker health, HTTP health on both prefixes, 30 concurrent playback and scan rounds, agent reconnect, DVR shutdown and crash recovery, WebDAV/FUSE stall recovery and offline provider simulations. The local archive SHA-256 is `4af9e162a6bbb13f0b84d800ad7be1c59ce0c4c1bc194e3cd2257d8087fa6e81`. The archive reloaded with the recorded platform, ID and six layers. It is on the disposable VM disk described in the [verification ledger](progress.md). The exact AMD64 image passed disposable-volume rollback against locally built TypeScript image sha256:900dd0c8cc3784b529016df905c980225ff8f471dea6ae841c29fbced14bbbbd. TypeScript reopened the Rust-written volume and a fresh pre-switch snapshot. Rust Anything 5.3.1 passed 50 cases per API prefix against the TypeScript reference and exact Rust image. The packaged Chromium journey passed playback, resume, touch navigation, simulated Cast, signed-link renewal including PDF, the offline worker upgrade and retained downloads. The exact packaged binary passed disruption and restore with the local folder and synthetic offsite backup fixtures. The full network-disabled paired fixture matched 988 HTTP responses and 205 registered methods against TypeScript using the packaged binary and web assets.

## December 13 exact worktree ARM64 image

The unmodified Rust Dockerfile built `nerdflix-rust:exact-arm64-59a4` after priming the locked compiler stage. Its image ID is `sha256:640975a9df4fd69f69248df26b40cb6431328836240d47eed4457a7bc3bf31a3` and its archive SHA-256 is `3b83bec20b55d59158ae3eccb42e82c7cf1bcb8de2db6b5aeaf869cf47978b31`. The image passed Docker health and both API health prefixes under QEMU and reloaded with the recorded platform, ID and layers. The archive is on the same disposable VM disk as the exact AMD64 archive. The reloaded archive passed concurrent playback and scans, HLS session eviction, agent restart, recording recovery, WebDAV/FUSE stall recovery and offline provider simulations under emulation. Disposable-volume rollback passed against TypeScript reference image sha256:15c2414bf0f8f7ee334d470a4647394ea8009cf79a3c05a48cd6178f935fecb6. The reference reopened the Rust-written volume and an independent pre-switch clone. Rust Anything 5.3.1 passed 50 cases on each API prefix. Chromium passed packaged playback and navigation, simulated Cast, signed media and PDF renewal, the offline worker upgrade, retained downloads and offline playback after the emulated transcode completed. The larger paired suite stopped when the TypeScript reference returned HTTP 502 during concurrent live startup under emulation. A focused follow-up exercised both servers and reproduced that result at both startup deadlines. A separate measurement with the same input and live FFmpeg arguments produced its first playlist in 44.5 seconds under emulation, beyond the 20-second API limit. Repeat successful live startup and shared-session eviction on native ARM64 in the authorized acceptance environment.

## Cutover proposal for review

Keep TypeScript as the default until the exact Rust image proposed for deployment passes the remaining gates and the operator approves a change window. The preserved [AMD64](#december-13-exact-worktree-amd64-image) and [ARM64](#december-13-exact-worktree-arm64-image) worktree archives completed local rollback before the static asset MIME correction. Use the rebuilt [MIME candidates](#static-asset-mime-candidate) for the current rehearsal and acceptance checks. Record the selected candidate's architecture, image ID, archive SHA-256, and the actual deployment's saved TypeScript image ID in the change record.

| Gate | Evidence needed to authorize a cutover |
| --- | --- |
| Build and archive | Hosted CI for the selected revision, passing packaged checks on the target architecture, and an archive that reloads with its recorded identity. The local ARM64 checks to date used emulation. |
| Data and rollback | A closed copy of the complete data directory, an immutable pre-switch snapshot, and an isolated rehearsal using the saved deployment configuration. Confirm SQLite integrity and foreign keys, existing paired devices and profiles, and TypeScript reopening a copy written by Rust. Confirm that the saved TypeScript image also starts with a fresh copy of the pre-switch snapshot. |
| Devices and providers | In authorized staging, verify the devices and codecs the installation relies on, including native TV controls, Cast, real tuner or DVR if used, required NAS mounts and outage recovery, and restoration from the configured offsite destination. Any live DNS, tunnel, router or account check needs a staging configuration and operator approval. |
| Start, stop and roll back | Confirm Docker and HTTP health at the actual bind address. Verify catalog, profile state, playback, progress after restart, mounted libraries and due recordings before reopening writes. Roll back for database or integrity errors, missing progress, an unavailable required share, failed required playback or recordings, or failed backup verification. |

Reopen active playback and readers to request fresh signed URLs for podcast enclosures, photos, comic pages, ROMs, offline downloads and trickplay. Open any affected EPUB or PDF again to request fresh links before reopening writes. Before reopening writes, test one already paired device and at least one representative signed media action per enabled client. The [production change window](#production-change-window) and [rollback procedure](#roll-back) give the order for an approved switch. Record the new pass and fail results before changing the default image.

## Static asset MIME candidate

The rebuilt AMD64 image `nerdflix-rust:mime-amd64-59a4` has ID `sha256:9b1e2ca95bffe63dbc139f890ceb8e589490b450ef8b3d24497d862910cb148c`. Its saved archive SHA-256 is `95e907aa5cc061e209633a5f5b25cb6c2570a349092f78faa269b426450dbe32`. A fresh guest recovered the exact archive bytes, restored the manifest with its original checksum, and reloaded the recorded image ID, architecture and layers. Docker health, both API health prefixes, a packaged MIME smoke, simulated providers, a playback and scan round, agent reconnect, WebDAV/FUSE recovery and DVR shutdown and crash recovery passed. See the [verification ledger](progress.md) for the candidate-specific checks.

The rebuilt ARM64 image `nerdflix-rust:mime-arm64-59a4` has ID `sha256:d356087ea7bed8fae611bf8699bda14a6b451239c3c473d1da51bf08863caf52`. Its saved archive SHA-256 is `7f64da18add869b0be27338bdc088dcd5fe8312b66148ed2ebe4eaf7547974c1`. The isolated engine reloaded the recorded platform and layers with checksums verified. Docker health, both API health prefixes, packaged MIME, simulated providers, playback and scans, agent reconnect, WebDAV/FUSE recovery and DVR shutdown and crash recovery passed under emulation. The native ARM64 workflow still needs a hosted run to verify the full paired live-tune gate.

Both images passed copied-volume rollback in a fresh guest against the locally built TypeScript reference `sha256:695f73ff9e540ef696836344b5e4bc5f64e96496d35b9841fabdd833fb332908`. TypeScript reopened and updated the Rust-written state, and a separate pre-switch clone retained the original progress.

Both exact images passed 50 Rust Anything replay cases per API prefix and the packaged Chromium journey, including signed-link renewal and retained offline downloads. AMD64 passed the 30-round playback and scan soak. The planned native CI parity Dockerfile also ran successfully with the two AMD64 packages, matching 1,050 HTTP responses and 205 registered API methods in a network-disabled container.

## Production change window

1. Record the deployed image ID, configuration, Compose project, media paths, ports, device mappings and the actual volume or bind mount at /data. Preserve the external configuration, certificates and credentials privately. Confirm the previous image can be started without pulling a changed tag.
2. Pause incoming writes and finish active recordings, ripping and uploads. Stop the old server before copying /data. Copy the entire closed data directory, including SQLite side files, remote credential keys and TLS material. Verify the copy can be opened in isolation. Keep a separate immutable backup. A database export alone cannot restore the complete service.
3. Rehearse using a separate copy and isolated networking. Do not run two schedulers against a writable volume or allow cloned provider state to reconnect to live services. Verify that UID 1000 can read the media and write /data. Enable write access to media only for features that need it.
4. Check the selected platform and devices, real clients, mounted libraries, playback, subtitles, progress after restart and DVR if used. Verify external providers only on an authorized test deployment. Block the switch for unknown database errors, lost progress, unavailable required shares or failed playback. Refresh signed links for the resource types listed in the setup guide.
5. When approved, use the same project and configured volume, applying docker-compose.rust.yml after docker-compose.yml. Run the checks below with the existing project environment. The override selects nerdflix-server-rust. Tag the verified local image first. Keep the regular Compose files for rollback. Do not use down -v.

```sh
docker image tag nerdflix-rust:candidate nerdflix-server-rust
docker compose -f docker-compose.yml -f docker-compose.rust.yml config --quiet
docker compose -f docker-compose.yml -f docker-compose.rust.yml up -d --no-deps --no-build --pull never server
docker compose ps server
curl -fsS "http://127.0.0.1:${PORT:-8080}/api/health"
```

Adjust the health address to the actual bind and port. Watch the server logs, client-visible failures, memory, disk usage and backup status through a full backup cycle. Keep tokens and signed links out of shared logs.

## Roll back

Quiesce writes and stop Rust. Save the post-switch data separately. First try the pinned previous image on a verified copy of the updated volume so that newer progress can be retained. The rehearsal script checks both paths. If integrity or compatibility fails, restore the pre-switch snapshot into a fresh volume, point the service at that volume and confirm the actual mount before starting. That fallback loses changes since the snapshot. Keep the newer copy for reconciliation. The commands below assume the verified data mount is already selected.

```sh
docker compose -f docker-compose.yml -f docker-compose.rust.yml stop server
HMP_IMAGE=nerdflix-node:previous docker compose -f docker-compose.yml up -d --no-deps --no-build --pull never server
docker compose ps server
curl -fsS "http://127.0.0.1:${PORT:-8080}/api/health"
```

Use the original deployment's saved image for a real rollback. The rebuilt TypeScript image in the verification example is for rehearsal. Check an existing paired device, profiles, watchlist, progress, signed playback, mounts and scheduled work before reopening writes.

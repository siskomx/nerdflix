# Nerdflix server port to Rust

## Start here

**Sol should follow [SOL-HANDOFF.md](SOL-HANDOFF.md) first.** It identifies the active worktree, the shared-client changes outside the baseline commit, the remaining tasks and the checks to run before resuming. Use the older work order below for reference.

The standalone Rust implementation is in [server-rust](../../server-rust/README.md). Start with the [verification ledger](progress.md) for current results and pending work. The [coverage map](coverage.md), [desktop acceptance](desktop.md) and [release checklist](release.md) track the current gates. The original work order below describes the target. Keep TypeScript runnable as the reference and rollback build. No production traffic or data is needed.

### Original prompt, superseded

> Implement the entire Nerdflix server port in this checkout. Read the repository instructions and all five files in docs/rust-port/. Follow decisions.md for the eight analyzer choices and dependency order. Require Rust Anything 5.3.1 HTTP recording and replay plus the independent compatibility suite. Start at the first unfinished dependency-ready task. Create the progress records in F0, then implement and verify one small slice at a time. Continue through all remaining tasks without waiting for review between slices. Persist evidence before context resets. After an interruption reconcile the worktree and rerun the last gate before resuming. Work locally. Leave the current deployment default intact and deliver the opt-in Rust image, CI, release candidate and rollback instructions. Never publish, deploy, open a real tunnel, change router settings or use live accounts. Report any remaining gaps by ID. Do not claim completion on skipped or simulated integration results.

### Scope and baseline

Reference commit `4c9ca49b188f45c2c88ccc10c68edcd6a9669e8e`. [routes.csv](routes.csv) assigns 207 explicit method/path registrations in [app.ts](../../server/src/app.ts) to tasks. Line numbers are navigation hints. 205 are under /api and two serve the agent relay. Also account for generated HEAD behavior, static files, unknown paths and the /api/v1 alias. [tasks.md](tasks.md) covers jobs and services without routes. Source and tests are authoritative over this snapshot. Check for changes before starting and again before final acceptance. Keep unrelated local edits.

* Implement under `server-rust/`. Keep `server/`, `web/`, `desktop/`, `android-mobile/` and `android-tv/` behavior unchanged. Read client call sites to settle wire format questions. Keep existing operator scripts usable, including server/scripts/fmstream-m3u.mjs as a separate utility.
* Use one stable Rust crate with lib.rs for app construction and main.rs for process wiring. Commit Cargo.lock to version control with the implementation. Prefer Axum, Tokio, tower-http, serde, rusqlite with bundled SQLite, reqwest and tracing. Pin compatible versions after checking local toolchains. Preserve OS paths, time units, numeric IDs, JS rounding, Unicode and nullable versus omitted JSON fields. Explicitly map extractor failures to the observed HTTP contract.
* Use a bounded blocking executor for SQLite, filesystem work and CPU-heavy analysis. Keep a connection for serialized writes and a separate scan connection. Apply connection pragmas individually. Never hold a transaction or shared lock over awaited network or subprocess work. Bound queues and cancel work on shutdown. Stream large bodies with backpressure. Use argument arrays for subprocesses, drain pipes and reap children.
* Keep adapters small. Inject the clock, external HTTP transports and process runners where tests need control. Use real implementations in the release binary. No forwarding to Node, empty success handlers, permanent disabled features, or production test switches. Retain FFmpeg and the other native utilities.
* Use only isolated temporary data. Never open the checkout's library.db, WAL, user .env, real media shares or saved service state. Construct an allowlisted child environment with temporary absolute paths, synthetic credentials and loopback bindings. Use local fixtures for all provider work. No global agent setup or system configuration changes are needed.

## Execution protocol

1. Follow [the execution order and decisions](decisions.md) using [task details](tasks.md) and the [original analyzer report](analysis.md). A task owns every CSV row with that ID plus all named non-HTTP behavior. Filter from repo root in PowerShell with `Import-Csv docs/rust-port/routes.csv | Where-Object task -eq 'P2'`. For each row read the full handler, shared hooks, imported functions, matching tests and at least one caller if one exists.
2. Work on one operation or a tightly coupled pair per iteration. First write a deterministic case against TypeScript, record expected effects, then implement Rust, compare, fix and rerun. Cover normal, denied and invalid or missing data where applicable. Add focused unit tests for branches the API cannot exercise. When a dependency crosses task boundaries, pull the smallest real prerequisite forward and record it under both IDs. Never mark the rest of the dependency done.
3. Maintain `docs/rust-port/progress.md` with baseline SHA, tool versions, task status, completed methods, next exact operation, changed paths, commands, counts, failures and outstanding environment checks. Use TODO, ACTIVE, BLOCKED, PASS. Keep machine-readable case mappings under `server-rust/compat/`. Update after each slice. Store no tokens, raw personal data or transient filesystem paths. Keep generated media, databases, target and raw captures ignored.
4. Run focused tests during edits and the full local gate at task boundaries. If results diverge, reproduce on a fresh fixture, inspect the reference handler and test, then reduce to a regression case. Never weaken assertions, modify reference behavior or regenerate expectations to conceal a difference. Document contradictory expectations and leave that case unresolved. Continue independent tasks if blocked. Revisit blocked work after dependencies change.
5. After each group re-read the ledger and check `git diff --check` plus `git status --short`. Respect RTK.md where installed. Do not reset the worktree, push, tag or release. Leave a resumable checkout. A context limit is a checkpoint, never a reason to silently trim scope.
6. Before stopping, record the current wave, task, route, fixture ID, test status, reference SHA, recording digest and next command. On resume check git status and the recorded baseline first. Rerun the last passing check and the unfinished case. If source, CLI or fixture inputs changed, isolate affected baselines and review the delta before recording a new version. Keep passing unrelated work intact. When blocked, capture the error, attempted remedies, precise prerequisite and dependent IDs. Continue independent work and retry after the prerequisite changes.

## Compatibility harness contract

F0 and F1 create the commands below. Use a small Node 22 test runner with built-in fetch/http, assert and child_process under server-rust/compat. Node is a development dependency only. Start the reference through a fixture entry point using server/node_modules/tsx and buildApp with explicit options. Resolve imports from server/ or use an absolute loader path. Start Rust with equivalent fixture options via a test-only binary or integration test. Test the real process entry points separately in an isolated container. Bind ephemeral ports, wait for health with a deadline and always close listeners, children and temp directories in finally. Never run both servers against one writable database.

* **Inventory** — extract actual methods and paths from Fastify registration or the TypeScript AST, including generic signatures and multiline calls. Compare to CSV and runtime OpenAPI after converting parameter notation. Check relay and static behavior separately. Generate the Rust registry from actual handlers. Fail on added, missing, duplicate or mis-owned routes. Keep a second inventory mapping every server/src production module and all 58 baseline test files to Rust tests, black-box cases or unchanged client tests with a reason. Inspect individual tests in the large mixed suites, especially app.test.ts. Preserve all assertions, including failure paths. Do not count files alone as coverage.
* **Case format** — record ID, task, method, route template, fixture, caller role, steps, expected status, headers, body checks, DB/file/process effects and reference test location. A step may bind a generated value for later steps on that same server. Each side creates its own pairing IDs, signatures, tokens and sessions. Never blindly replay captured credentials. Recreate fixtures between scenarios. Use deterministic clocks for expiry and schedules.
* **Compare** — compare parsed JSON including array order, errors, empty responses and nullability. Compare meaningful headers including MIME, redirects, cache validators, range and disposition. For opaque values assert shape, lifetime, uniqueness and successful follow-up use. Keep a narrow reviewed list of field-specific normalizations. Compare files by bytes or digest, SQL by sorted logical rows, and encoded video by playlist semantics, ffprobe streams, duration tolerance and successful decoding. Record the actual tolerance in each case. A 200 alone never proves playback.
* **Fixtures** — empty first run, legacy schema, populated multi-profile library, private libraries, missing share, Unicode paths, tiny generated audio/video with chapters and subtitles, image, EPUB, comic, game save, sample feeds, simulated tuner and disposable WebDAV. Create fixtures inside temp roots. Use fixed timestamps and known deterministic data. Log reproducible case IDs and sanitized diffs. Use a disposable Linux environment for mount and process tests.
* **Rust Anything is required.** Follow the [HTTP recording protocol](decisions.md#required-http-recording-and-replay) in F0, F2, each route task and V1. The runner must include replay in completed and final comparisons and in CI. Missing tooling blocks verification. Continue independent implementation, keep affected checks open and never substitute an unverified pass.

## Commands and completion

Run from repo root with the local RTK prefix as appropriate. The first block checks the reference in a clean disposable checkout with Node 22, npm, FFmpeg and ffprobe. Use the CI Linux job for shell glob compatibility. Record any pre-existing failures separately.

```sh
rtk npm --prefix server ci
rtk npm --prefix server run typecheck
rtk npm --prefix server test
rtk node --test desktop/ladder.test.js desktop/agent.test.js desktop/desktop.test.js
```

The implemented parity script checks route inventory drift and performs stateful comparisons. The replay script records and verifies deterministic HTTP cases. The proposed per-task runner remains open. For multi-step flows record deferred assertions with the later task ID and require them before closing that group.

```sh
rtk cargo build --manifest-path server-rust/Cargo.toml --locked
rtk cargo fmt --manifest-path server-rust/Cargo.toml --all -- --check
rtk cargo clippy --manifest-path server-rust/Cargo.toml --locked --all-targets --all-features -- -D warnings
rtk cargo test --manifest-path server-rust/Cargo.toml --locked --all-features
rtk node server/scripts/rust-replay.mjs
cd server
rtk node --import tsx scripts/rust-parity.ts
```

Finish with a report linking the ledger, case results, counts, before/after measurements, build instructions, limitations and rollback drill. Distinguish implementation complete, integration verified and ready to deploy. External hardware or account checks may remain unverified. List them explicitly and keep the default deployment unchanged. No automatic cutover.

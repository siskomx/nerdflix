# Sol implementation decisions

Use this file to interpret the [5.3.1 report](analysis.md). The report ranks code units and proposes several possible migration strategies. The work order here selects a standalone Rust server. Keep [tasks.md](tasks.md) for acceptance criteria and [routes.csv](routes.csv) for ownership.

## Execution order

Start with F0, F1 and F2. Build the minimum real schema, test launchers, HTTP shell and health check needed for comparisons. Then implement the following waves in order. Use the report's **Pieces, in port order** for the exact source list. Work on one module and its tests at a time. Domain code can pass unit checks while its owning route task stays ACTIVE. Reuse earlier code across tasks. Never port a module twice.

| Wave | Work before moving on |
| --- | --- |
| 0 | Implement the 17 independent modules from agents through youtube. Start with the openapi and dbbackup helpers. Use local doubles around external services. |
| 1 | Port logic/ with its unit tests, then direct. Prioritize fingerprint and playback cases. Keep tests for unchanged client code running in Node. |
| 2 | Port detect first, then directmap, hls, jobs, library, livenet, pangolinctl, podcasts, recordings, rename and rip. Reuse F1 database code. Test process and provider boundaries independently. |
| 3 | Complete auth, backup, db, directtls and webhooks. Implement books, comics, games, libraries and photos together under S1/M1/M2/M3. Share root resolution, visibility rules and scan types. Remove cyclic imports through a common domain module. Run one mixed-library scan with all four media types before closing this unit. |
| 4 | Complete directctl, media, scan and scanWorker. Verify rescans and isolated profile reads against the wave 3 fixture. |
| 5 | Complete collections, playlists and tv against the real catalog queries. |
| 6 | Integrate app handlers in the task order below. Exercise each operation immediately when ready. Keep the same production router throughout. |
| 7 | Finish index lifecycle in O3, then V1, V2 and V3. Repeat the final comparison on the packaged build. |

Wave 6 task sequence, with the linked library tasks kept together:

```text
A1 A2 A3
S1 M1 M2 M3
S2 S3 S4
C1 C2 C3
P1 P2 P3
X1 X2 X3 X4
N1 N2
L1 L2 L3 L4
O1 O2
R1 R2 R3
```

Record each S1/M1/M2/M3 result individually. Close the group only after all four pass jointly, including scan counts, access, progress and restart. Track P1 links until P2/P3, C2 events until X3, and N1 integration until N2/L2. When a later dependency becomes ready, rerun the earlier cases. Check open dependencies before V1. An unsupported platform check stays BLOCKED while other work advances.

## Decisions D1 through D8

| ID | Implementation and proof |
| --- | --- |
| D1 | Use one server-rust binary and one shared Axum router. Preserve the regular listener and optional direct TLS listener with distinct listener policy. Use separate test processes for comparison. Skip front-door, wire, lift and napi-rs scaffolding because they introduce a second app layout or runtime fallback. Verify the final image runs with Node absent. |
| D2 | Preserve exact HTTP error text and bodies including empty bodies. Require exact replay. Map framework defaults explicitly and test malformed input, unknown paths and missing resources. |
| D3 | Remove tsx from the Rust runtime. The existing start script and scan worker run TypeScript. Replace them with the Rust binary and background worker. Keep tsx in reference tooling. |
| D4 | Use [tower-http ServeDir](https://docs.rs/tower-http/latest/tower_http/services/struct.ServeDir.html) with the fs feature. Add explicit index, ETag, conditional GET, MIME and cache handling wherever the defaults differ. Compare static and unknown API paths separately. |
| D5 | Use [instant-acme](https://docs.rs/instant-acme/latest/instant_acme/) for ACME, rcgen for CSR/key creation where needed and tokio-rustls for TLS. Preserve account and certificate files, DNS-01 lifecycle, renewal, reload and restart. Verify with a local ACME double and loopback TLS. |
| D6 | Start with [portmapper](https://docs.rs/portmapper/latest/portmapper/) behind a narrow adapter. Before integration, test whether the pinned version supports TCP, explicit gateway, distinct exact external/internal ports, PCP, NAT-PMP, UPnP, lease renewal, retry and cleanup. Compare directmap.ts and its tests. If the high-level client omits a control, use protocol-specific adapters such as [igd-next](https://docs.rs/igd-next/latest/igd_next/) for UPnP and implement the missing controls in Rust. Reject silently substituted ports. Keep unresolved capabilities BLOCKED. Only use simulated gateways. |
| D7 | Use [Axum](https://docs.rs/axum/latest/axum/) and Tower. Implement the Fastify hooks, request limits, parsers, alias rewriting, static fallback and response headers explicitly. Test routing precedence, wildcard and implicit HEAD behavior on both prefixes. |
| D8 | Use the joint wave 3 library unit and wave 6 integration group above. No temporary cross-language calls within this group. |

During F1 check dependency API compatibility, platform support and licensing against the selected versions and record them in Cargo.lock and the ledger. A crate recommendation is a starting choice. Verify all required behavior locally before marking a task PASS.

## Required HTTP recording and replay

Use Rust Anything **5.3.1** for deterministic HTTP comparisons. Obtain the [pinned release](https://github.com/erkamyaman/rust-anything/releases/tag/v5.3.1) locally and verify its published SHA-256. The Windows x64 MSVC ZIP used for planning had SHA-256 `545518645a136194fcaf5cc9a04cdbf08b4cea2fc11cb1ccb9d6eb62b1cb1612`. Other platforms need their own digest. Use an absolute executable path if absent from PATH. No global setup. From the checkout root verify the source inventory:

```sh
rtk rust-anything --version
rtk rust-anything analyze server --lang ts --include "src/**" --exclude "**/*.test.ts" --whole-app
```

1. **F0** builds an isolated temporary recording directory per suite. Place only requests.jsonl and reference.cjs there initially. The launcher imports the real TypeScript buildApp by absolute path, creates a new deterministic fixture per start, binds 127.0.0.1 on PORT and exposes health. Keep this directory separate from both source trees. Never point record at the checkout. The CLI writes rust/app-cases/http under its chosen root.
2. **F1/F2** build a fixture binary using the real Rust router and matching per-start state. Stage a copy named candidate.exe on Windows or candidate on Unix in the suite directory. Keep test-only setup out of the release build. Run a health smoke test, then expand into one suite per task. For packaged verification start the actual image via a test launcher that forwards PORT and cleans up the disposable container.
3. Use explicit HTTP JSONL, one object per line. A minimal first case is `{"name":"F2-health","method":"GET","path":"/api/health"}`. Add the versioned alias and deterministic positive and error cases. Validate request bodies and headers against what the reference actually received. Use synthetic data exclusively. The explicit corpus replaces auto-generated trap inputs. Include the edge cases below yourself.
4. From the temporary suite directory run these commands in order. For Unix use `--build "./candidate"`. The first replay validates the original against its own recording. Use the same recording for every candidate attempt.

```sh
rtk rust-anything app record . --http --inputs requests.jsonl --ready "GET /api/health" --no-traps --error-bodies exact -- node reference.cjs
rtk rust-anything app replay . --redact
rtk rust-anything app replay . --build "./candidate.exe" --redact
```

5. Require a successful exit, a nonempty recorded set, every intended case present and equal passed/total counts for both replays. Capture counts, version, input digest, reference SHA and sanitized discrepancies before replay overwrites its report. Treat dropped or unstable cases as unresolved. Isolate interacting requests in separate suites. On divergence rerun the same suite against the reference first. Do not relax comparison settings. Keep baseline fixtures and generator code reproducible, with raw output in ignored scratch storage.
6. **Every route task** maps each method/template to replay case IDs or a reason it needs the independent runner plus that runner's passing case IDs. Use replay for all deterministic HTTP cases. Use the independent runner for dynamically bound identifiers, sessions, generated signatures, streaming, database effects, timers and subprocesses. Check headers and secondary effects there even when replay passes. Require both layers at V1 and CI. Run replay again after packaging in V3. The separate `rust-anything gate` command targets bridge-generated crates. This standalone crate uses app replay, Cargo checks and the full compatibility runner.

## JavaScript compatibility checklist

Add paired fixture tests wherever the report flags these risks. Keep the test inputs and compare outputs with the original before selecting Rust semantics.

* **Text** — cover emoji, surrogate-pair boundaries, combining accents and non-ASCII titles. Convert UTF-16 offsets explicitly when the source uses JS string indices. Avoid slicing Rust strings at arbitrary byte positions.
* **Patterns** — inventory lookaround, backreferences, flags, captures and replacements. Prefer small parsers or explicit predicates when Rust regex lacks a feature. Compare matching and nonmatching samples, empty captures and repeated delimiters.
* **Ordering** — test numeric-looking keys, duplicate entries, tie breaks, insertion order, case, accents and locale-aware sorting. Use ordered structures or explicit sorting when order reaches clients.
* **Values** — preserve missing versus null fields, truthiness of empty values, numeric coercion, boundary rounding and seconds versus milliseconds. Check exact serialized errors. Validate array order and optional properties.
* **Async state** — test overlapping operations, callbacks, late failures, timeouts, cancellation and restart. Bound shared state and verify each result is delivered once. Compare persisted outcomes and resource cleanup.

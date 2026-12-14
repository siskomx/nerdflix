# Rust migration plan: server (TypeScript/JavaScript)

1 package, 87 source files (5929 lines), 58 test files, 0 UI files, grouped into 45 units.

> Planned: what `--package` and `--include` chose. Left out: files `--include` does not match: 1 file (`scripts/`). `--package`, `--include` and `--exclude` choose what is planned.

| Ready | Caution | Blocked | Keep in source language |
| ---: | ---: | ---: | ---: |
| 29 | 16 | 0 | 0 |

## Start here

Best first ports: safe to port (readiness) and worth porting (loops and string work, tests, size).

| # | Unit | Lines | Priority | Readiness | Tests | Bridge | Main risks |
| ---: | --- | ---: | ---: | ---: | ---: | --- | --- |
| 1 | `src/detect.ts` | 45 | 84 | 91 | 1 | napi-rs | String offsets and slicing (1); Async and promises (7); Insertion-ordered maps and object keys (1) |
| 2 | `src/recordings.ts` | 126 | 78 | 82 | 1 | napi-rs | String offsets and slicing (3); Async and promises (4); Insertion-ordered maps and object keys (3) |
| 3 | `src/pangolinctl.ts` | 63 | 76 | 88 | 1 | napi-rs | Async and promises (25); State outside the arguments (globals, environment) (2); Dynamic typing (1) |
| 4 | `src/tunnel.ts` | 35 | 75 | 99 | 1 | napi-rs | String offsets and slicing (1); State outside the arguments (globals, environment) (2) |
| 5 | `src/tv.ts` | 76 | 73 | 86 | 0 | napi-rs | String offsets and slicing (1); Intl and locale-aware strings (1); Insertion-ordered maps and object keys (5) |
| 6 | `src/update.ts` | 23 | 72 | 91 | 1 | napi-rs | Regex features the `regex` crate lacks (2); Async and promises (5); State outside the arguments (globals, environment) (2) |
| 7 | `src/dbbackup.ts` | 20 | 72 | 89 | 1 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (1); Insertion-ordered maps and object keys (1) |
| 8 | `src/remotes.ts` | 110 | 72 | 77 | 2 | napi-rs | String offsets and slicing (3); Async and promises (12); Insertion-ordered maps and object keys (5) |
| 9 | `src/direct.ts` | 64 | 71 | 83 | 1 | napi-rs | String offsets and slicing (1); Async and promises (13); Callback-shaped APIs (2) |
| 10 | `src/edits.ts` | 43 | 71 | 82 | 1 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (1); Dynamic typing (6) |

### `src/detect.ts`

45 lines in 1 file, wave 2, priority 84, readiness 91, bridge **napi-rs**.

- Imports `src/logic/`: port it first, or port them together.
- 1 test file imports it directly.
- String offsets and slicing x1: `src/detect.ts:15`
- Async and promises x7: `src/detect.ts:11`, `src/detect.ts:13`, `src/detect.ts:25`
- Insertion-ordered maps and object keys x1: `src/detect.ts:35`
- Callback-shaped APIs x1: `src/detect.ts:25`
- Number semantics x4: `src/detect.ts:14`, `src/detect.ts:42`, `src/detect.ts:46`
- Exceptions x1: `src/detect.ts:12`

### `src/recordings.ts`

126 lines in 1 file, wave 2, priority 78, readiness 82, bridge **napi-rs**.

- Imports `src/logic/`: port it first, or port them together.
- 1 test file imports it directly.
- String offsets and slicing x3: `src/recordings.ts:19`, `src/recordings.ts:28`, `src/recordings.ts:83`
- Async and promises x4: `src/recordings.ts:107`, `src/recordings.ts:113`, `src/recordings.ts:118`
- Insertion-ordered maps and object keys x3: `src/recordings.ts:83`, `src/recordings.ts:103`, `src/recordings.ts:104`
- Callback-shaped APIs x3: `src/recordings.ts:93`, `src/recordings.ts:95`, `src/recordings.ts:98`
- Exceptions x2: `src/recordings.ts:113`, `src/recordings.ts:126`
- Clock and random numbers x2: `src/recordings.ts:64`, `src/recordings.ts:107`

### `src/pangolinctl.ts`

63 lines in 1 file, wave 2, priority 76, readiness 88, bridge **napi-rs**.

- Imports `src/cloudflare.ts`, `src/direct.ts`: port them first, or port them together.
- 1 test file imports it directly.
- Async and promises x25: `src/pangolinctl.ts:10`, `src/pangolinctl.ts:11`, `src/pangolinctl.ts:12`
- State outside the arguments (globals, environment) x2: `src/pangolinctl.ts:7`, `src/pangolinctl.ts:8`
- Dynamic typing x1: `src/pangolinctl.ts:10`
- Exceptions x6: `src/pangolinctl.ts:13`, `src/pangolinctl.ts:43`, `src/pangolinctl.ts:57`
- Clock and random numbers x2: `src/pangolinctl.ts:39`
- JSON round-trips x1: `src/pangolinctl.ts:11`

### `src/tunnel.ts`

35 lines in 1 file, wave 0, priority 75, readiness 99, bridge **napi-rs**.

- Leaf: imports no other unit.
- 1 test file imports it directly.
- String offsets and slicing x1: `src/tunnel.ts:7`
- State outside the arguments (globals, environment) x2: `src/tunnel.ts:18`, `src/tunnel.ts:26`

### `src/tv.ts`

76 lines in 1 file, wave 5, priority 73, readiness 86, bridge **napi-rs**.

- Imports `src/logic/`, `src/media.ts`: port them first, or port them together.
- String offsets and slicing x1: `src/tv.ts:55`
- Intl and locale-aware strings x1: `src/tv.ts:55`
- Insertion-ordered maps and object keys x5: `src/tv.ts:42`, `src/tv.ts:52`, `src/tv.ts:72`
- JSON round-trips x3: `src/tv.ts:21`, `src/tv.ts:45`, `src/tv.ts:54`

## Why these picks, and what is left to decide

- `src/detect.ts`: Pick 1 of 10: priority 84, readiness 91, 45 lines, status ready.
  - 1 of 2 exports cannot cross the bridge as declared: `bridge` keeps it in the original and says why.
  - Look at `src/detect.ts:15`.
- `src/recordings.ts`: Pick 2 of 10: priority 78, readiness 82, 126 lines, status ready.
  - Within 2 priority points of `src/pangolinctl.ts`: the scores do not tell them apart. Ask which the user needs first.
  - 9 of 10 exports cannot cross the bridge as declared: `bridge` keeps them in the original and says why.
  - Look at `src/recordings.ts:19`, `src/recordings.ts:28`, `src/recordings.ts:83`.
- `src/pangolinctl.ts`: Pick 3 of 10: priority 76, readiness 88, 63 lines, status ready.
  - Within 1 priority points of `src/tunnel.ts`: the scores do not tell them apart. Ask which the user needs first.
- `src/tunnel.ts`: Pick 4 of 10: priority 75, readiness 99, 35 lines, status ready.
  - Within 2 priority points of `src/tv.ts`: the scores do not tell them apart. Ask which the user needs first.
  - 1 of 2 exports cannot cross the bridge as declared: `bridge` keeps it in the original and says why.
  - Look at `src/tunnel.ts:7`.
- `src/tv.ts`: Pick 5 of 10: priority 73, readiness 86, 76 lines, status ready.
  - Within 1 priority points of `src/update.ts`: the scores do not tell them apart. Ask which the user needs first.
  - 6 of 7 exports cannot cross the bridge as declared: `bridge` keeps them in the original and says why.
  - Look at `src/tv.ts:55`.
- `src/update.ts`: Pick 6 of 10: priority 72, readiness 91, 23 lines, status ready.
  - Ties with `src/dbbackup.ts` on priority; it comes first by its higher readiness. If the user needs `src/dbbackup.ts` sooner, take that one first.
  - 1 of 3 exports cannot cross the bridge as declared: `bridge` keeps it in the original and says why.
  - Look at `src/update.ts:13`, `src/update.ts:24`.
- `src/dbbackup.ts`: Pick 7 of 10: priority 72, readiness 89, 20 lines, status ready.
  - Ties with `src/remotes.ts` on priority; it comes first by its higher readiness. If the user needs `src/remotes.ts` sooner, take that one first.
  - 1 of 2 exports cannot cross the bridge as declared: `bridge` keeps it in the original and says why.
  - Look at `src/dbbackup.ts:8`, `src/dbbackup.ts:10`, `src/dbbackup.ts:11`.
- `src/remotes.ts`: Pick 8 of 10: priority 72, readiness 77, 110 lines, status ready.
  - Within 1 priority points of `src/direct.ts`: the scores do not tell them apart. Ask which the user needs first.
  - 5 of 8 exports cannot cross the bridge as declared: `bridge` keeps them in the original and says why.
  - Look at `src/remotes.ts:27`, `src/remotes.ts:52`, `src/remotes.ts:96`.
- `src/direct.ts`: Pick 9 of 10: priority 71, readiness 83, 64 lines, status ready.
  - Ties with `src/edits.ts` on priority; it comes first by its higher readiness. If the user needs `src/edits.ts` sooner, take that one first.
  - 1 of 5 exports cannot cross the bridge as declared: `bridge` keeps it in the original and says why.
  - Look at `src/direct.ts:42`.
- `src/edits.ts`: Pick 10 of 10: priority 71, readiness 82, 43 lines, status ready.
  - 6 of 7 exports cannot cross the bridge as declared: `bridge` keeps them in the original and says why.
  - Look at `src/edits.ts:6`, `src/edits.ts:12`, `src/edits.ts:13`, `src/edits.ts:22`.

## Order by package

Packages come after the workspace packages they use. Inside a package, port by wave: a unit's imports are in earlier waves.

### 1. nerdflix-server (`.`, node, 58 test files)

| Wave | Unit | Status | Lines | Readiness | Bridge | Main risks |
| ---: | --- | --- | ---: | ---: | --- | --- |
| 0 | `src/tunnel.ts` | ready | 35 | 99 | napi-rs | String offsets and slicing (1); State outside the arguments (globals, environment) (2) |
| 0 | `src/art.ts` | ready | 31 | 98 | napi-rs | Async and promises (7); Insertion-ordered maps and object keys (1) |
| 0 | `src/continue.ts` | caution | 17 | 95 | napi-rs | String offsets and slicing (1); Dynamic typing (2) |
| 0 | `src/tailscale.ts` | ready | 64 | 93 | napi-rs | Async and promises (11); State outside the arguments (globals, environment) (2) |
| 0 | `src/youtube.ts` | ready | 24 | 93 | napi-rs | String offsets and slicing (1); Async and promises (3) |
| 0 | `src/invites.ts` | caution | 33 | 91 | napi-rs | String offsets and slicing (4); Clock and random numbers (2) |
| 0 | `src/trickplay.ts` | caution | 28 | 91 | napi-rs | Insertion-ordered maps and object keys (2); Async and promises (2) |
| 0 | `src/update.ts` | ready | 23 | 91 | napi-rs | Regex features the `regex` crate lacks (2); Async and promises (5) |
| 0 | `src/dbbackup.ts` | ready | 20 | 89 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (1) |
| 0 | `src/offsite.ts` | ready | 25 | 87 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 0 | `src/cloudflare.ts` | ready | 25 | 86 | napi-rs | String offsets and slicing (1); Async and promises (11) |
| 0 | `src/icy.ts` | ready | 28 | 86 | napi-rs | Regex features the `regex` crate lacks (3); String offsets and slicing (1) |
| 0 | `src/agents.ts` | ready | 73 | 84 | napi-rs | String offsets and slicing (2); Callback-shaped APIs (5) |
| 0 | `src/edits.ts` | ready | 43 | 82 | napi-rs | String offsets and slicing (3); Regex features the `regex` crate lacks (1) |
| 0 | `src/openapi.ts` | ready | 24 | 80 | napi-rs | String offsets and slicing (2); Regex features the `regex` crate lacks (2) |
| 0 | `src/remotes.ts` | ready | 110 | 77 | napi-rs | String offsets and slicing (3); Async and promises (12) |
| 0 | `src/live.ts` | ready | 125 | 72 | napi-rs | String offsets and slicing (14); Regex features the `regex` crate lacks (1) |
| 1 | `src/direct.ts` | ready | 64 | 83 | napi-rs | String offsets and slicing (1); Async and promises (13) |
| 1 | `src/logic/` | caution | 1166 | 0 | napi-rs | String offsets and slicing (64); Regex features the `regex` crate lacks (61) |
| 2 | `src/rename.ts` | caution | 38 | 97 | napi-rs | String offsets and slicing (2); Dynamic typing (1) |
| 2 | `src/directmap.ts` | ready | 34 | 95 | napi-rs | Callback-shaped APIs (4); Dynamic typing (1) |
| 2 | `src/detect.ts` | ready | 45 | 91 | napi-rs | String offsets and slicing (1); Async and promises (7) |
| 2 | `src/pangolinctl.ts` | ready | 63 | 88 | napi-rs | Async and promises (25); State outside the arguments (globals, environment) (2) |
| 2 | `src/recordings.ts` | ready | 126 | 82 | napi-rs | String offsets and slicing (3); Async and promises (4) |
| 2 | `src/rip.ts` | ready | 43 | 82 | napi-rs | String offsets and slicing (2); Async and promises (9) |
| 2 | `src/podcasts.ts` | caution | 68 | 81 | napi-rs | String offsets and slicing (3); Async and promises (4) |
| 2 | `src/library.ts` | caution | 222 | 73 | napi-rs | String offsets and slicing (10); Dynamic typing (1) |
| 2 | `src/jobs.ts` | ready | 170 | 68 | napi-rs | String offsets and slicing (2); Async and promises (21) |
| 2 | `src/hls.ts` | ready | 181 | 63 | napi-rs | Regex features the `regex` crate lacks (3); String offsets and slicing (2) |
| 2 | `src/livenet.ts` | ready | 157 | 60 | napi-rs | String offsets and slicing (1); Regex features the `regex` crate lacks (1) |
| 3 | `src/db.ts` | ready | 2 | 100 | napi-rs | State outside the arguments (globals, environment) (1) |
| 3 | `src/auth.ts` | caution | 78 | 90 | napi-rs | String offsets and slicing (6); Insertion-ordered maps and object keys (1) |
| 3 | `src/backup.ts` | caution | 65 | 89 | napi-rs | String offsets and slicing (3); Dynamic typing (5) |
| 3 | `src/webhooks.ts` | caution | 49 | 78 | napi-rs | String offsets and slicing (2); Date parsing (1) |
| 3 | `src/directtls.ts` | ready | 83 | 76 | napi-rs | Date parsing (1); Async and promises (15) |
| 3 | `src/books.ts` | caution | 390 | 39 | napi-rs | String offsets and slicing (28); Intl and locale-aware strings (2) |
| 4 | `src/scanWorker.ts` | ready | 8 | 99 | napi-rs | String offsets and slicing (1); Exceptions (1) |
| 4 | `src/scan.ts` | caution | 15 | 97 | napi-rs | Async and promises (2); State outside the arguments (globals, environment) (2) |
| 4 | `src/directctl.ts` | caution | 63 | 83 | napi-rs | Regex features the `regex` crate lacks (2); String offsets and slicing (1) |
| 4 | `src/media.ts` | ready | 341 | 52 | napi-rs | String offsets and slicing (5); Intl and locale-aware strings (3) |
| 5 | `src/playlists.ts` | caution | 55 | 93 | napi-rs | String offsets and slicing (3) |
| 5 | `src/collections.ts` | caution | 46 | 92 | napi-rs | String offsets and slicing (4) |
| 5 | `src/tv.ts` | ready | 76 | 86 | napi-rs | String offsets and slicing (1); Intl and locale-aware strings (1) |
| 6 | `src/app.ts` | caution | 1468 | 0 | napi-rs | String offsets and slicing (27); Regex features the `regex` crate lacks (20) |
| 7 | `src/index.ts` | ready | 85 | 84 | napi-rs | State outside the arguments (globals, environment) (32); Async and promises (5) |

## npm dependencies

| Package | Units | Rust | Fit | Note |
| --- | ---: | --- | --- | --- |
| `@fastify/static` | 1 | ? | unknown |  |
| `acme-client` | 1 | ? | unknown |  |
| `port-mapper` | 1 | ? | unknown |  |
| `fastify` | 1 | axum | partial | Middleware ports by hand. |

## Risk guide

- **String offsets and slicing** (High): Rust slices strings at UTF-8 byte offsets that fall on character boundaries. Convert offsets from the source's indexing units as needed and test with non-ASCII text.
- **Regex features the `regex` crate lacks** (High): Lookaround, backreferences and the `y` flag are not in the `regex` crate. Use `fancy-regex` for those patterns, or rewrite them, and test them on non-ASCII text: `\w`, `\b` and case-insensitive matching differ between engines even where a pattern compiles. JS `/i` without `u` never matches a non-ASCII letter to an ASCII one, Rust `(?i)` does (`ſ` matches `s`, the Kelvin sign `K` matches `k`): write `(?i-u)` or compare with `eq_ignore_ascii_case`.
- **Regexes built at runtime** (High): Patterns come from data or config, in the original language's regex syntax. Rust regex syntax differs, so user-visible behavior can change. Pin it with tests on real patterns.
- **Dynamic typing** (Medium): Values whose shape is checked at runtime need an explicit Rust enum or `serde_json::Value`.
- **Insertion-ordered maps and object keys** (Medium): JS Map, Set and object keys keep insertion order. `HashMap` does not: use `indexmap` wherever order reaches output. With serde_json's `preserve_order`, `Map::remove` swaps the last key into the hole: use `shift_remove` for JS `delete`. Sort with `js::sort` when a comparator can return NaN: the order then depends on V8's algorithm.
- **Exceptions** (Low): Represent source exceptions with `Result`. Preserve the original exception type and message when errors cross the bridge.
- **Async and promises** (Medium): Promises become futures. Bridge with napi-rs `async fn` or `wasm-bindgen-futures`, or keep the async shell in JS and port the sync core.
- **Callback-shaped APIs** (Medium): Function-typed parameters and methods cross the bridge on every call. Keep boundaries coarse: pass data in, get data out.
- **Number semantics** (Low): JS numbers are f64; bitwise ops truncate to i32; parseInt is lenient. Pick Rust integer types deliberately. Printing differs: `${n}` gives `1e+21`, `1e-7` and `0` for -0 where Rust's `{}` does not, so use `js::number_to_string`. `Math.round` rounds halves up (-2.5 gives -2), Rust's `round` away from zero: use `js::math_round`. `toFixed` rounds exact halves up ((2.5).toFixed(0) is "3"), Rust's `{:.0}` to even.
- **JSON round-trips** (Low): JSON.stringify key order and number formatting must match `serde_json` output if the result is user-visible.
- **Clock and random numbers** (Low): Results that depend on the time or on random numbers differ on every run, so a plain recording cannot pin them down. Record with `record --pin-clock` (TS/JS with the napi bridge, Python): `Date.now()`, `new Date()` and `Math.random` (`time.time`, `datetime.now` and `random`) then return fixed values during record, diff and gate, and the port reads the same ones from `src/port/pinned.rs` (`now_ms()`, `random()`, a documented mulberry32). Or pass the time and the seed in as parameters.
- **Intl and locale-aware strings** (High): `Intl.Segmenter`, `Intl.Collator`, `normalize` and the `toLocale*` methods run on the engine's ICU data. ICU4X (`icu_segmenter`, `icu_collator`, `icu_normalizer`) covers them, but engines still differ at the edges: V8 splits a katakana compound such as "ドラゴンクエスト" with its CJK dictionary where ICU4X keeps it whole. Record CJK, Thai and accented inputs, and list a difference you accept in `known-diffs.jsonl`.
- **Date parsing** (High): `Date.parse` and `new Date(string)` accept implementation-defined formats: V8 takes `Wed, 25 Nov 2026 10:00:00 GMT`, `May 1, 21` and `Wed Sep 1 2021 08:43:51 (Coordinated Universal Time)`, rolls `2026-02-30` over to 2 March, and reads a date-time without a zone in local time. No crate parses the same set. Port the formats the data really holds, and test them with a generator of date strings, not only the recorded cases: dates inside other encodings rarely come out of `record` or `fuzz`.
- **URL and encoding APIs** (Medium): `new URL` and `URLSearchParams` follow the WHATWG URL standard: the `url` crate does too (`host` with a default port dropped, IDNA to Punycode, `query_pairs` for `searchParams`). `atob` validates its input before decoding, `TextDecoder` replaces bad UTF-8 and drops a leading BOM, `btoa` takes Latin-1: port each exactly, and record malformed inputs.
- **State outside the arguments (globals, environment)** (Medium): A function that reads or changes a module, package or global variable, or reads the environment, does not depend on its arguments alone: a port owns a second copy of the variable (other code of the source module no longer sees its changes) and a recording holds this machine's value. `bridge` keeps such an export in the source language; port it together with the state, or pass the state in as a parameter.

## Whole app

Shape: **server**.

| Entry point | Kind | Found from |
| --- | --- | --- |
| `src/directtls.ts` | server | `createServer(` at src/directtls.ts:68 |
| `src/index.ts` | server | `.listen(` at src/index.ts:74 |

### Every dependency

| Dependency | Declared | Used by | Rust | Fit | Note |
| --- | --- | --- | --- | --- | --- |
| `tsx` | yes | 0 | - | none | Loads TS/JS config or plugins at runtime. Keep loading in JS and pass data to Rust. |
| `@fastify/static` | yes | 1 | ? | unknown |  |
| `acme-client` | yes | 1 | ? | unknown |  |
| `port-mapper` | yes | 1 | ? | unknown |  |
| `fastify` | yes | 1 | axum | partial | Middleware ports by hand. |

### Pieces, in port order

- wave 0: `src/agents.ts` (73 lines)
- wave 0: `src/art.ts` (31 lines)
- wave 0: `src/cloudflare.ts` (25 lines)
- wave 0: `src/continue.ts` (17 lines)
- wave 0: `src/dbbackup.ts` (20 lines)
- wave 0: `src/edits.ts` (43 lines)
- wave 0: `src/icy.ts` (28 lines)
- wave 0: `src/invites.ts` (33 lines)
- wave 0: `src/live.ts` (125 lines)
- wave 0: `src/offsite.ts` (25 lines)
- wave 0: `src/openapi.ts` (24 lines)
- wave 0: `src/remotes.ts` (110 lines)
- wave 0: `src/tailscale.ts` (64 lines)
- wave 0: `src/trickplay.ts` (28 lines)
- wave 0: `src/tunnel.ts` (35 lines)
- wave 0: `src/update.ts` (23 lines)
- wave 0: `src/youtube.ts` (24 lines)
- wave 1: `src/direct.ts` (64 lines)
- wave 1: `src/logic/` (1166 lines)
- wave 2: `src/detect.ts` (45 lines)
- wave 2: `src/directmap.ts` (34 lines)
- wave 2: `src/hls.ts` (181 lines)
- wave 2: `src/jobs.ts` (170 lines)
- wave 2: `src/library.ts` (222 lines)
- wave 2: `src/livenet.ts` (157 lines)
- wave 2: `src/pangolinctl.ts` (63 lines)
- wave 2: `src/podcasts.ts` (68 lines)
- wave 2: `src/recordings.ts` (126 lines)
- wave 2: `src/rename.ts` (38 lines)
- wave 2: `src/rip.ts` (43 lines)
- wave 3: `src/auth.ts` (78 lines)
- wave 3: `src/backup.ts` (65 lines)
- wave 3: `src/books.ts`, `src/comics.ts`, `src/games.ts`, `src/libraries.ts`, `src/photos.ts`, tangled: one piece (390 lines)
- wave 3: `src/db.ts` (2 lines)
- wave 3: `src/directtls.ts` (83 lines)
- wave 3: `src/webhooks.ts` (49 lines)
- wave 4: `src/directctl.ts` (63 lines)
- wave 4: `src/media.ts` (341 lines)
- wave 4: `src/scan.ts` (15 lines)
- wave 4: `src/scanWorker.ts` (8 lines)
- wave 5: `src/collections.ts` (46 lines)
- wave 5: `src/playlists.ts` (55 lines)
- wave 5: `src/tv.ts` (76 lines)
- wave 6: `src/app.ts` (1468 lines)
- wave 7: `src/index.ts` (85 lines)

### Decisions for the user

**D1** (shape): The app is a server, entered through src/directtls.ts, src/index.ts. Port every entry point, in that shape?

> Yes: an axum front door (`app front-door`) takes the server over first

**D2** (error text): `app replay` compares the original's error messages (error bodies) byte for byte. Is their exact wording part of the contract (scripts or users match on it)?

> Keep it exact (the default) when anything reads the messages; otherwise record with `--error-bodies status-only`, so a case that fails with the original's exit code or status passes on other wording

**D3** (dependency tsx): No crate does what tsx does (declared, no unit imports it; Loads TS/JS config or plugins at runtime. Keep loading in JS and pass data to Rust). Reimplement what the app uses, or drop the feature?

> Reimplement only the part the app uses, proved by its recorded cases

**D4** (dependency @fastify/static): Which crate replaces @fastify/static (used by 1 unit)?

> Research it against primary sources into rust/research/@fastify-static.md before porting what uses it

**D5** (dependency acme-client): Which crate replaces acme-client (used by 1 unit)?

> Research it against primary sources into rust/research/acme-client.md before porting what uses it

**D6** (dependency port-mapper): Which crate replaces port-mapper (used by 1 unit)?

> Research it against primary sources into rust/research/port-mapper.md before porting what uses it

**D7** (dependency fastify): fastify maps to axum only in part (used by 1 unit; Middleware ports by hand). Use it?

> Use axum, and record cases for the behavior it does not cover

**D8** (tangled units): src/books.ts, src/comics.ts, src/games.ts, src/libraries.ts, src/photos.ts import each other (390 lines). Port them as one piece?

> Yes: one piece in wave 3, no glue between its parts

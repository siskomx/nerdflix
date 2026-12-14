# Unified Nerdflix 0.101 progress

The write branch is `IQx/nerdflix-rust-server`, based on `2822e3f`. The reference is Home Media Player `40d2594`. The existing ARMv7 server preparation edit remains outside this work.

| Slice | Code map | Status |
| --- | --- | --- |
| 1 · Profile contract | `library-core/src/preferences.rs`, `server-rust/src/profile_preferences.rs`, movie catalog language filter | Profile routes and owner-scoped preferences implemented. Service routes follow in slice 2. |
| 2 · Server media and network | `webvideo.rs`, `live.rs`, `playback.rs`, `vpn.rs`, `pangolin_connector.rs` | Web catalog and trusted adapter protocol, bounded playback failover, live filters, recent channels and health, opt-in VPN and Newt lifecycle. Locked server library compile passed after correcting preference reads. Runtime binaries and opt-in configuration belong to slice 6. |

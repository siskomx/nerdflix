# Shared library implementation progress

- Phase 1 complete. `library-core/` and the golden hybrid fixture cover source ordering, explicit copy selection, session-bound actions and per-copy progress. The locked Rust suite passed all four cases on the bounded retry after correcting integer-versus-float assertions in the fixture test. Next, wire the browser and Windows adapters.

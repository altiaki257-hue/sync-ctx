# sync-ctx plugin: owner summary (Ticket 2C)

**Trust boundaries.** The plugin runs unsandboxed on the daemon host, like any Paseo plugin. It reads only `*.ctx.md` sources and their includes inside the workspace root. Paths are confined by realpath, symlinks and junctions are not followed, and secret-looking files and files over 512 KiB are refused. Sources come from a bounded discovery walk (depth 6, 100 files) and every RPC re-checks that gate. Filesystem errors returned to the client carry no absolute host paths. Writes: Build writes only a verified in-root `<dir>/_ctx`; a tag toggle rewrites one directive line in the source, under a mutex, with sha checks before and after and an atomic swap.

**`agent.open.before`.** Acts only when the user has explicitly selected a slice for that agent. It compiles in memory, never writes, and never throws. On any failure it injects nothing (never a stale `_ctx` file), at most a one-line notice. Injection is capped by `maxInjectBytes` (default 128 KiB, max 512 KiB) and can be turned off with `autoInject`. Unselected agents cost nothing beyond reading the selection.

**Reload.** Reloading closes the watchers and hooks. Idle agents reopen before their next prompt; active turns are not interrupted.

**Live verification (Paseo 0.20.2, daemon not restarted).**
- Root build and `plugin` typecheck passed. Plugin tests: 27/27 pass. Root suite: 106 tests, 105 pass, 0 fail.
- `paseo plugin install` first failed: the bundler rejected `sync-ctx/core` resolved through the `file:..` symlink (`Plugin modules belong in client/, server/, or shared/`, pointing at `dist/core/index.d.ts`). Fix: `plugin/.npmrc` with `install-links=true`, so npm installs a real copy into `plugin/node_modules`. No source or test changed.
- After the fix: `paseo plugin ls` shows `sync-ctx running yes`, error empty. `paseo plugin logs sync-ctx` shows `Plugin ready`. `paseo plugin reload sync-ctx` shows `Stopping plugin`, `Plugin stopped`, `Loading plugin`, `Plugin ready`, with no errors. The earlier failures in the log are from before the fix.

**Consequence of the copy.** Changes to the root library do not reach the plugin until `npm run build` at the root and `npm install` in `plugin/` are re-run. Plugin `typecheck` and `test` build the core first but use the root build, not the copy.

**Polish resolved (2D, owner-approved 2026-12-10).** Slice picker shows an error toast when the metadata write fails; the settings draft resets when the revision changes; the pill keeps its previous status while a new revision loads; the Command Center and `/sync-ctx` open handlers no longer throw if the workspace is unavailable; `build` maps raw fs errors to typed errors without host paths.

**Remaining non-blocking polish (from 2A/2B reviews).** The client UI has had no live visual check in the Paseo app. Panel styling and copy can be tightened. The baseline store is bounded but in-memory only, so freshness shows as unknown after a daemon restart.

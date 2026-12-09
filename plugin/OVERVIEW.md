Sync-ctx lets you choose which parts of a workspace's `*.ctx.md` source files each agent sees. A Context Slicer panel lists the sources in a workspace, shows every tagged block and which targets include it, and lets you toggle block tags. A slice picker and a composer pill attach a chosen slice, one source and one target, to an agent. When that agent opens, the compiled slice is added to its system prompt.

Sources are Markdown files named `*.ctx.md` with `@sync` and `@preamble` blocks. The plugin compiles them with the sync-ctx library, in memory, and compares the result with the last build so the panel can show whether a slice is fresh or stale. The Build action writes the compiled files to a `_ctx` folder beside the source. Editing a block tag rewrites that one directive line in the source file.

Setup: the plugin needs Paseo 0.20.2 or later and has been tested on Windows only. It needs no accounts, tokens or external services. Two settings are available:

- Inject selected slices (default on). When off, no agent receives a slice.
- Maximum injected size (default 128 KiB, range 4 KiB to 512 KiB). A slice larger than this is not injected.

What it reads and writes:

- It reads `*.ctx.md` files and the files they include, only inside the workspace root. It finds sources by walking up to 6 folders deep and 100 files, and does not follow symlinks or junctions. Files over 512 KiB, and files that look like secrets, are refused.
- It writes only when you press Build (the `_ctx` folder of one source) or toggle a block tag (that source file). Both writes are atomic and check that the file has not changed since you opened it.
- The agent hook only reads. Nothing is sent outside your machine.

Limits: an agent gets a slice only when you select one for it. Agents with no selection are not touched. If a slice cannot be produced, the agent opens normally, with at most a short notice. Reloading the plugin applies to idle agents the next time they are prompted; a turn in progress is not interrupted.

Sync-ctx lets you choose which parts of a workspace's `*.ctx.md` source files each agent sees. A Context Slicer panel lists the sources in a workspace, shows every tagged block and which targets include it, and lets you toggle block tags. Each block shows how many tokens it contributes, and blocks over 800 tokens are flagged as hotspots. Compile warnings, and a note when discovery stopped at its file/depth cap, appear above the blocks. A slice picker and a composer pill attach a chosen slice, one source and one target, to an agent. When that agent opens, the compiled slice is added to its system prompt.

Sources are Markdown files named `*.ctx.md` with `@sync` and `@preamble` blocks. The plugin compiles them with the sync-ctx library, in memory, and compares the result with the last build so the panel can show whether a slice is fresh or stale. The Build action writes the compiled files to a `_ctx` folder beside the source. Editing a block tag rewrites that one directive line in the source file. If the change would also move other blocks in or out of a target through `requires`, nothing is written: the panel lists the affected blocks and asks you to apply anyway or cancel.

The preview's cache figure is labeled "Cache prefix (API split)": it is the shared prefix the slices give the API, measured against the threshold set in the source's `cache` frontmatter (1024 tokens by default). Whether a provider caches it depends on how the rest of the prompt is assembled.

Send delta: when an agent's slice has changed since it was injected, the composer pill popover shows the changed blocks and two buttons, Copy delta and Send delta. Send delta queues one compact message with the added, changed and removed blocks to that agent. When only a paragraph or list item of a large block changed, only that unit is sent, after checking that it rebuilds the new block exactly; otherwise the whole block is sent. Copy delta copies the same text. It waits for the agent's running turn to finish and never interrupts it. It only sends the delta you were looking at: if the source changed again, nothing is sent and the popover refreshes. After a successful send the agent counts as up to date, so the pill goes from stale to fresh and the next edit is diffed from there. A failed send changes nothing and the agent stays stale. A delta larger than the maximum injected size is not sent.

`@include` outlines: in a `*.ctx.md` source, `@include path:outline` includes a short structural outline of a file (headings of Markdown files, exports of TypeScript and JavaScript files, definitions of Python files, with line numbers) instead of the whole file. The outline is typically 100 to 350 tokens. `@include path#name` includes one TypeScript, JavaScript or Python symbol instead.

Setup: the plugin needs Paseo 0.20.2 or later and has been tested on Windows only. It needs no accounts, tokens or external services. Installing from Git runs a locked `npm ci` and a TypeScript build of the bundled `sync-ctx/core` package, then installs production dependencies only. Two settings are available:

- Inject selected slices (default on). When off, no agent receives a slice.
- Maximum injected size (default 128 KiB, range 4 KiB to 512 KiB). A slice larger than this is not injected.

What it reads and writes:

- It reads `*.ctx.md` files and the files they include, only inside the workspace root. It finds sources by walking up to 6 folders deep and 100 files, and does not follow symlinks or junctions. Files over 512 KiB, and files that look like secrets, are refused.
- It writes files only when you press Build (the `_ctx` folder of one source) or toggle a block tag (that source file). Both writes are atomic and check that the file has not changed since you opened it.
- The agent hook only reads. Send delta sends text only to the agent you pressed it for, through Paseo. Nothing is sent outside your machine.

Limits: an agent gets a slice only when you select one for it. Agents with no selection are not touched. If a slice cannot be produced, the agent opens normally with a short notice naming the reason, and any slice injected earlier is removed. Reloading the plugin applies to idle agents the next time they are prompted; a turn in progress is not interrupted.

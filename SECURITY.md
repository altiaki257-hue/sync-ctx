# Security

sync-ctx reads Markdown sources and the files they `@include`, and writes compiled
context files. It is designed to fail closed: on any doubt it reports an error and
writes nothing.

## Library and CLI

- **Strict parsing.** Frontmatter and directives are validated strictly. Unknown keys
  or tags, unclosed blocks or fences, stray `@end`, and unsafe includes fail with
  `file:line` and no output is written.
- **Include root confinement.** `@include` paths are confined to `--root` (default:
  the source's directory). Absolute, UNC, `..`-escaping and symlink-escaping paths
  are rejected; paths are resolved with the native real path before the check.
- **Windows path tricks.** NTFS alternate data streams, trailing dots or spaces, and
  8.3 short names are rejected or resolved to their real path before the root check.
- **Secret paths.** `.env*`, `*.key`, `*.pem`, `*.p12`, `*.pfx`, `id_rsa`, `id_ed25519`,
  `id_ecdsa`, `id_dsa`, `.npmrc`, `.netrc`, `settings.local.json`, `credentials*` and `.git/**`
  are never included.
- **Size and depth caps.** 512 KiB per included file, 2 MiB cumulative expanded
  output, include depth 8, no include cycles.

## Paseo plugin

- **Workspace allowlist.** Sources are found only inside the workspace root (bounded
  walk of 6 folders and 100 files, no symlinks or junctions). Every RPC re-checks
  that the requested source is on this allowlist.
- **Compile before swap.** Block-tag edits and builds compile in memory first, verify
  the result, re-check the source hash, then replace files atomically. A source that
  changed since you opened it is never overwritten.
- **Agent open hook.** `agent.open.before` is read-only, append-only, and applies only
  to agents with an explicit slice selection. It fails open by design: if a slice
  cannot be produced the agent opens normally with at most a short notice.
- **Send delta.** `send-delta` takes `expectedCurrentSha` and sends nothing if the
  source changed since the delta was shown. Messages larger than `maxInjectBytes`
  are not sent. Text goes only to the chosen agent through Paseo.
- **No directory handles.** Change watching is stat polling; the plugin keeps no
  Windows directory handles open, so folders can be renamed or deleted.
- No network access, accounts or tokens.

## Reporting a vulnerability

Please report suspected vulnerabilities privately using GitHub's "Report a
vulnerability" (private security advisory) on this repository rather than a public
issue. Include a minimal source file that reproduces the problem.

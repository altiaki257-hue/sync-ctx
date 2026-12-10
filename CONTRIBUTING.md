# Contributing

## Setup

Node 24+.

```text
npm install && npm run typecheck && npm test
```

Plugin, after the root install:

```text
cd plugin
npm install
npm run typecheck && npm test
```

`plugin/` holds a copy of the core (`install-links=true`). After changing `src/`, refresh it with
`rm -rf node_modules/sync-ctx && npm install` inside `plugin/`. [MAP.md](MAP.md) lists the modules.

## Invariants

- `sync-ctx/core` has zero runtime npm dependencies.
- `src/core/` writes nothing to stdout and never calls `process.exit`.
- Output is deterministic: rebuilding unchanged input is byte-identical.
- Fail closed: on doubt, report `file:line` and write nothing.
- Fenced code is never rewritten.

## Pull requests

- One focused change per pull request.
- A bug fix comes with a test that fails without it. Do not special-case or weaken a test to pass.
- Update `README.md`, `llms.txt`, `llms-full.txt` and `CHANGELOG.md` when behaviour changes.
- Quote measured numbers only when they can be reproduced from this repository.
- CI runs on Ubuntu and Windows and must pass.

## Security

Do not open a public issue for a vulnerability. Follow [SECURITY.md](SECURITY.md).

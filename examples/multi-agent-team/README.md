# Multi-agent team example

One source, [`team.ctx.md`](team.ctx.md), gives a planner, a backend coder, a frontend coder and a
reviewer their own context from one API document ([`docs/api.md`](docs/api.md)).

From the repository root:

```text
npm install                                                          # also builds dist/
node dist/cli.js check examples/multi-agent-team/team.ctx.md --strict
node dist/cli.js stats examples/multi-agent-team/team.ctx.md --cache
node dist/cli.js audit examples/multi-agent-team/team.ctx.md
node dist/cli.js build examples/multi-agent-team/team.ctx.md         # writes _ctx/<target>.md
```

| Feature | Where |
|---|---|
| `@preamble` | Team rules, byte-identical at the start of all four files |
| `@sync` and groups | `builders` reaches backend and frontend |
| `requires` | frontend and reviewer also receive the `contract` blocks |
| `cache: { model: opus-5.5, basePrefixTokens: 3000 }` | 512-token threshold; the short preamble is eligible only because of the assumed (not measured) 3000-token harness prefix |
| `@include ...#Heading` | Endpoints and Errors sections |
| `@include ...:outline` | The planner sees the document's headings and line numbers, not its bodies |
| `untagged: error` | Content that nobody receives fails the build |

`_ctx/` is ignored by this repository's `.gitignore`.

---
# Demo source used by the README and the token-savings test.
targets: [planner, coder, reviewer, tester]
groups:
  impl: [coder, tester]
  api: [coder]
requires:
  tester: [api]
untagged: omit
budgets:
  default: 4000
  coder: { soft: 3000, hard: 6000 }
---

# Project Orion

Maintainer scratch notes: these lines are untagged, so with `untagged: omit` no agent receives them.
Remember to rotate the staging database snapshot before the quarterly review.

<!-- @preamble: all -->
## Shared rules

- Answer in terse bullet points; no filler.
- Never commit secrets, never push, never deploy.
- Cite `file:line` for every claim about code.
- Prefer small, reversible changes and say what you verified.
- When unsure, stop and ask the leader instead of guessing.
<!-- @end -->

## Architecture

<!-- @sync: planner, reviewer -->
Orion has three services. The gateway terminates TLS and authenticates requests,
the worker runs queued jobs with at-least-once delivery, and the store persists job
state in Postgres with optimistic locking on the `version` column.

Every job must be idempotent because the worker retries on lease expiry. Planners
should split features along these service boundaries; reviewers should reject
changes that couple the gateway directly to the store.
<!-- @end -->

<!-- @sync: impl -->
### Build

```bash
npm ci
npm run build   # emits dist/
```
<!-- @end -->

## API contract

<!-- @sync: api -->
@include docs/api.md#Endpoints
<!-- @end -->

## Review checklist

<!-- @sync: reviewer -->
| Check            | Severity |
|------------------|----------|
| Tests cover edge | high     |
| No secrets       | blocker  |
<!-- @end -->

<!-- @sync: all, !planner -->
## Testing

Run `npm test` before reporting. A change without a failing-then-passing test is not done.

<!-- @sync: tester -->
Write tests first for every bug fix and keep fixtures under `test/fixtures/`.
<!-- @end -->
<!-- @end -->

## Roadmap

<!-- @sync: planner -->
Q1 ships job priorities; Q2 adds multi-region failover. Sequence work so the store
migration lands before the worker changes that depend on it.
<!-- @end -->

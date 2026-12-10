---
targets: [planner, backend, frontend, reviewer]
groups:
  builders: [backend, frontend]
  contract: [backend]
requires:
  frontend: [contract]          # frontend also receives the blocks tagged "contract"
  reviewer: [contract]
untagged: error                 # every content line must be assigned to someone
# basePrefixTokens: assumed (not measured) harness system prompt + tools sent ahead of each slice.
cache: { model: opus-5.5, basePrefixTokens: 3000 }  # 512-token minimum cacheable prefix
budgets:
  default: 2000
  planner: { soft: 800, hard: 1500 }
---

# Bookshelf service

<!-- @preamble: all -->
## Team rules

- Reply in short bullets and cite `file:line` for claims about code.
- Never commit secrets, push or deploy.
- The API contract is the source of truth; propose changes to it before changing code.
- Say what you ran and what it printed. Ask when a requirement is unclear.
<!-- @end -->

## Plan

<!-- @sync: planner -->
Split work along the endpoint boundaries below and give each task one owner.
The outline lists the sections of the API document without their bodies.

@include docs/api.md:outline
<!-- @end -->

## API contract

<!-- @sync: contract -->
@include docs/api.md#Endpoints
<!-- @end -->

## Error handling

<!-- @sync: builders, reviewer -->
@include docs/api.md#Errors
<!-- @end -->

## Your task

<!-- @sync: backend -->
Implement the handlers. Validate every request body and return the documented error shape.
<!-- @end -->

<!-- @sync: frontend -->
Build the book list and the "add book" form. Show the server's `message` next to the field it names.
<!-- @end -->

<!-- @sync: reviewer -->
Reject a change that adds an undocumented status code, skips validation or logs request bodies.
<!-- @end -->

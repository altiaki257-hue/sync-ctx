# Orion API

## Endpoints

| Method | Path            | Purpose            |
|--------|-----------------|--------------------|
| POST   | /jobs           | enqueue a job      |
| GET    | /jobs/:id       | fetch job state    |
| DELETE | /jobs/:id       | cancel a job       |

```ts
// Heading-like lines inside code are not section boundaries:
// ## Not a heading
type Job = { id: string; version: number; state: 'queued' | 'running' | 'done' };
```

### Errors

Errors use RFC 9457 problem+json with a stable `type` URI.

## Changelog

- v2: added DELETE /jobs/:id

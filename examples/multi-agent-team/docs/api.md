# Bookshelf API

JSON over HTTPS. Every request carries `Authorization: Bearer <token>`.

## Endpoints

### GET /books

Returns `200` with `{ "books": Book[], "next": string | null }`. Query: `limit` (1-100, default 20) and `cursor`.

### POST /books

Body: `{ "title": string, "author": string, "year"?: number }`. Returns `201` with the created `Book`.
`title` and `author` are 1-200 characters.

### DELETE /books/{id}

Returns `204`. Deleting a missing book returns `404`.

## Errors

Every error body is `{ "code": string, "message": string, "field"?: string }`.

| Status | Code           | When                          |
|--------|----------------|-------------------------------|
| 400    | `invalid_body` | A field fails validation      |
| 401    | `unauthorized` | The token is missing or wrong |
| 404    | `not_found`    | No book has that id           |

## Operations

Deploys run from `main` after review. Logs keep request ids, never request bodies.

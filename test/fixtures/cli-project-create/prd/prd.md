# PRD: todo-api

A small HTTP API for personal todo lists.

## Stack

- Python 3, managed with uv
- FastAPI for the HTTP layer
- pytest for tests, ruff for lint and format

## Scope (M0)

- Create, list, complete and delete todos (see `api/endpoints.md`)
- In-memory storage; persistence comes later
- Every endpoint covered by a pytest test

## Out of scope

Authentication, multiple users, a web frontend.

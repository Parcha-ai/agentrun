---
packages: @parcha/agentrun-serve
kind: feature
---
A backend in front of the server can read a ready upload's bytes at `GET /v2/files/{file_id}/content` with a server token (`AGENTRUN_TOKENS`), to check the files a run names before it admits the run. `capabilities.features.files.content` is `true` on a server that serves it; an earlier build leaves it out.
- The answer is the bytes as `application/octet-stream`, streamed from the upload a piece at a time and never past the file's `size_bytes`, which its Content-Length names. HEAD answers the headers alone.
- The file is read as `GET /v2/files/{file_id}` reads it: in a request's workspace (`AgentRun-Workspace`, on an API-only server), that workspace's files alone. Another workspace's file, a pending one and an unknown id are each `404 not_found`.
- A key made in the console, the console's own session and a server token sent for a person (`AgentRun-Caller`) are `403 forbidden` there: the host's own token, naming nobody, alone reads the bytes; no credential, or one the server does not take, is `401`. The address is not an operation of the served document, so a proxy that serves its users the document's operations never hands it on.
- An API-only server serves GET and HEAD on it, scoped or not.

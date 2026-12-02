---
packages: @parcha/agentrun-serve
kind: fix
---
A request that arrives with its own `X-Request-Id` keeps it: the answer's `X-Request-Id` and its error's `request_id` are the id the caller sent, so behind a proxy that sets one (a UUID, for example) the header and the error body name the same request. An id is kept when it is one header value of letters, digits, `_` and `-`, at most 64 characters; any other, or none, is replaced by a new `req_` id with 16 hex digits, as before. The warming answers a server gives while its store opens do the same.

---
packages: @parcha/agentrun-serve
kind: fix
---
A timeline's long texts are checked in a worker thread. The result is the same. A read that shows each call whole (`calls=whole`) keeps what it cut, as the plain timeline did. When the check is not made in two minutes, or the server has no memory for it, the timeline and `GET /runs/{id}` answer 503 with `Retry-After`; a start or a message is still answered, with the run withheld.

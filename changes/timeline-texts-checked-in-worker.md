---
packages: @parcha/agentrun-serve
kind: fix
---
A timeline's long texts are checked in a worker thread. The result is the same. A read that shows each call whole (`calls=whole`) keeps what it cut, as the plain timeline did. A timeline whose check is not made in two minutes, or that the server has no memory for, answers 503 with `Retry-After`; the run's view is then served withheld.

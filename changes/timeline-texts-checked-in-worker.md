---
packages: @parcha/agentrun-serve
kind: fix
---
A timeline's long texts are checked in a worker thread. The result is the same. A read that shows each call whole (`calls=whole`) keeps what it cut, as the plain timeline did. When the check is not made in two minutes, or the server has no memory for it, the timeline and `GET /runs/{id}` answer 503 with `Retry-After`; a start or a message is still answered, with the run withheld. A run's export answers 503 too, and a trigger that hands on its last run's result tries its firing again. Reads of one run at once are made one after another. A text over 32M characters, or one the server's memory limit could never hold the check of (over about 9M characters on 1 GiB), is shown as `[redacted]`. The timeline's event stream answers 503 too when its first page is refused.

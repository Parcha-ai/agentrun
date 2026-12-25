---
packages: @parcha/agentrun-serve
kind: fix
---
A timeline's long texts are checked in a worker. The result is the same. A read that shows each call whole (`calls=whole`) keeps what it checked, as the plain timeline did. When the check can't be made now, the timeline, its event stream, a run's export and `GET /runs/{id}` answer 503 with `Retry-After`; a start or a message is still answered, with the run withheld. While the container has too little free memory, the read of a very long text answers 503 and works once memory is free. A text too long for this server to check at all is shown as `[redacted]`. A trigger that hands on its last run's result tries its firing again. Reads of one run at once are made one after another. The event stream opens with its first page, or before it with keepalives when that page is slow. A run whose read is slow or refused holds back no other run's notices; its own are told once it can be read.

---
packages: @parcha/agentrun-serve
kind: fix
---
Reading an ended run no longer slows down each time the server makes a GitHub installation token. A new or expired token used to drop every kept answer of every ended run, so its next read was built again from its whole journal. A token made after an answer was read can't be in it, so the answer now stays kept. It is built again when it was cut of something and a token is gone, when a token may be older than the answer or is longer than every value held before, and whenever a lasting value is saved, changed or removed. An ended run's trace (`GET /runs/{id}/trace`) is now kept too, as its other answers are. What a run shows is unchanged.

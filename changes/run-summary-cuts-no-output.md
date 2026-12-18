---
packages: @parcha/agentrun-serve
kind: fix
---
A run's list item and its end's notice no longer cut the run's output, answer or input, which neither keeps. Each is built on the server's event loop on every change to a run, and the build still made the whole view first: a completed workflow whose output is large (some hundred KiB of mixed-script text) was read whole once for each held value, and held the loop for seconds at a time. While the loop was held, the server answered polling reads (`GET /v2/runs/{id}`, `/v2/runs`, `/v2/agents/{id}`, `/v2/runs/{id}/usage`) with `503 loop_behind`. A run's own read (`GET /v2/runs/{id}`) still serves its output cut of every held value. It now cuts that output once for each output and set of held values and keeps the result, as it already did for the run's answer and input. A second read of an unchanged run does not cut it again, a value saved since is cut on the next read, and a purged run's kept output is forgotten with its other text.

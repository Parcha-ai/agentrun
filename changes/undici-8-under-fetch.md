---
packages: @parcha/agentrun-serve
kind: fix
---
A run's process, and the server or runner itself, no longer dies when an answer's body waits unread while its server closes the connection. The undici that Node 24 bundles under `fetch` and `WebSocket` throws from the socket's end event in that case (nodejs/undici#5360), where no caller can catch it. That happened when a slow client held the model proxy back, or when a web fetch paused between writes, and it ended the process with every run in it. Each process now puts undici 8's HTTP/1 client (already a dependency) under `fetch` and `WebSocket` before anything calls out, and `installEnvProxy` installs undici 8's proxy agent with the same proxies and direct hosts. The module was already loaded, so a run's process starts no slower.

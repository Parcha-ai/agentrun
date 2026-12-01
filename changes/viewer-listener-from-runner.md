---
packages: @parcha/agentrun-serve, @parcha/pi-browser
kind: fix
---
A run's own process no longer chooses where the server connects for its browser viewer. The runner makes the viewer's listening socket (on loopback, or on its `AGENTRUN_RUNNER_LIVE_HOST` address) and hands it to the run's process on fd 5 (`AGENTRUN_VIEWER_FD`); each hand-over names that socket's port and the runner's own host, and the process supplies only the session's tag, the viewer's path id and its token. Before, the process named the port and host itself, so code in a run could point the server's viewer check and WebSocket proxy at another service on the runner's loopback or at another listed host.
- The server still dials only loopback, or the hosts and IPv4 blocks in `AGENTRUN_RUNNER_HOSTS`. A row that names any other host is now refused in words on the server's log (`live_host_refused`), once per host, instead of reading as a viewer that does not answer.
- pi-browser's `createLiveView` takes `listen: { fd, host }`: it serves on a listening socket its parent made and handed down, and the viewer's link names `host` and that socket's port. The process listens on that socket once: a later live view given the same `fd` (a run's pass rebuilt after a fault) takes it over, on the same port, and the earlier view's links answer 404.
- Live view of browser and desktop computers works as before, on one machine and with runners on other hosts. Desktop and phone viewers were already registered by the runner's own listener.

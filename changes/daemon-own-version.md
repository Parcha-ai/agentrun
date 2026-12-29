---
packages: @parcha/agentrun-computer
kind: fix
---
A server and a runner on different releases accept each other's computer daemon, as long as the daemon itself did not change. The daemon was stamped with each release's version, so its bytes differed in every release: while an update had reached the server and not yet the runners, a computer that fetches the daemon from the server (Render, Fly, Cloudflare, Freestyle, Maritime, and Daytona and Modal desktops) did not start, and one that was running was refused when it connected again. The daemon now has its own version, which moves only when its source does, and a provider's `version` is that one where its computers run the daemon.

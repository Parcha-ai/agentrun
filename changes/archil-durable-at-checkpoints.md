---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A run's tools in an Archil computer (pi's `bash`, `read`, `edit` and `write` among them) no longer wait for the run's folder to sync at each call. A call that changes the folder starts its sync in the background and answers; inside the computer the change is there at once. The folder is made durable where it is kept at checkpoints: before `grep`, which reads the disk's own search, and at the release's final sync. A command also asks for its exit together with its output, so a short one answers in two round trips to the computer instead of three. On E2B each sync waited for was a round trip and an Archil flush, about 260 ms per call. Failure behavior: a computer lost between a change and its sync loses that change, as a release whose final sync fails already says. Through `syncingClient`, `mount.sync` is now the client's shared sync (a synced folder's delta, not computerd's), coalesced with one in flight.

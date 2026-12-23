---
packages: @parcha/agentrun-serve
kind: fix
---
A media program can make 64 media calls, up from 32, and one that asks for more ends by the limit's name. The run's error is `media_failed` with `details.reason: "refused"`, and its message says the limit and how many calls finished; before, it read as an unexpected server error. Each `media.list`, `search`, `upload`, `run` and `save` counts as one call. Files saved before the limit are kept and finished calls are charged once, as before. A program's whole script time grows with the limit, from 90 to 180 seconds, and a program already running when the server is upgraded gets both. A program that uses all of that time ends the same way, with the time limit and the finished calls in its message. Waiting for a model does not count in it. A script sandbox that does not start is started once more before the run fails. Upgrade every runner: one on an older build still stops a program at 32 calls.

---
packages: @parcha/agentrun-serve
kind: fix
---
A run on an Archil disk that saves a large file that is not text (a generated video, for example) no longer holds its runner's event loop while the file is checked for the runner's secrets. Writes, creates and synced files over 64 KiB, and each piece of a streamed sync, are now checked in a worker thread. Before, the check ran on the runner's main thread, at about a fifth of a second per MiB, and a big enough file stopped the runner's heartbeat until a supervisor killed the runner and every run it held. The check is the same: text is cut in place, and a binary file that holds a secret is refused. A check that misses its deadline (two minutes plus a second per MiB) refuses the write, and the tool gets a refusal it can read. The run's log notes the kind and size of each big check as it starts.

A runner's stall profile now writes its line from its watch thread while the loop is still held, so a stall that ends in a kill still names the code that held it. A stall in one native call, which the profiler can't sample, is logged as `profile=unanswered`.

---
packages: @parcha/agentrun-serve
kind: fix
---
A held event loop or a slow store write no longer loses a run's claim, and a runner that takes back its own run keeps its computer. Before, a server whose log writes stalled on a busy disk could not renew its claims in time: each run was claimed again at a new epoch, its sandbox deleted and a new one made, and whatever ran in the background there was gone.
- Serve writes its own log lines to a file or pipe off the event loop, through one bounded queue (4 MiB). When the queue is full it drops lines and later writes `log_lines_dropped lines=N`. Its lines are flushed at close, and the last ones still go out on a fatal exit.
- A claim deadline that fires late (the process was held) renews the claim once before giving it up. The renew is fenced on the claim's epoch and runner, so another runner's claim of the run always wins, and the runner's own poll never claims a run it still holds. A commit on its way when the deadline fired, refused on the lease that ran out, is written under the claim the renew keeps. `runner_claim_lost` says how late its deadline fired (`late_ms`), and a renew that keeps the claim says `runner_claim_revived`.
- On SQLite, a claim's renew runs on its own connection to the store, ahead of the writes queued on the runner's connection, with an 8 s deadline from its call that covers opening that connection too.
- A claim lost while its runner goes on leaves the run's sandbox, desktop or phone running for one minute. If the same runner (same process) claims the run again, it attaches that computer again with its files, its processes and its folder's mount (an Archil mount keeps its credential), and the run is not told it was replaced. Any other claim makes a new one and deletes the old one, as before. One no claim takes back is deleted at the minute.
- `runner_gauge` says the longest the event loop was held since the last gauge line (`loop_delay_ms`).

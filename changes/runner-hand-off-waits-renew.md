---
packages: @parcha/agentrun-serve
kind: fix
---
A run a runner claims in a batch starts under its latest lease. While the batch reads its rows, the runner's renews keep the claim alive, and the batch hands the renewed claim to the run's loop. A renew still on its way at that hand-off was dropped: the loop started on the claim before it, its deadline reckoned from that older lease, until the loop's own next renew about one renew interval later. The hand-off now waits for that renew's answer and takes its claim and its time, or, if the renew found the claim lost, starts nothing. Writes were never at risk, since the store fences them on the claim's epoch and lease, not on the runner's copy.

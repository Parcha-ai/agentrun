---
packages: @parcha/agentrun-serve
kind: fix
---
A runner whose event loop was held again while it renewed a claim after a late loss deadline no longer gives up a claim its renew keeper kept renewed. The renew's window or its store bound used to run out during the hold and lose the claim on the first turn after it, though the store still held the lease for this runner; another runner then took the run over a lease later. While the keeper renewed within the window, the renew now goes on: a renewal the store granted stands however late it is read, and a renew that failed is sent again. A fenced answer still loses the claim at once, and a hold longer than the keeper covers still loses it. The `runner_hand_back cause=claim_lost why=not_renewed` line now says why such a renew gave up: `revive=window`, `revive=threw` or `revive=fenced`.

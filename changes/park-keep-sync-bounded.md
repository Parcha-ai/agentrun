---
packages: @parcha/agentrun-serve
kind: fix
---
A park that keeps a computer with a synced folder now waits for its own sync for at most 15 s (`FINAL_SYNC_MS`), the same bound as the final sync. That sync lands what was written since the final sync. If it does not land within the bound, the park keeps nothing and the computer is released as at the run's end. Before, a sync that never answered held the park indefinitely.

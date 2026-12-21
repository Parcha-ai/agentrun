---
packages: @parcha/agentrun-serve
kind: fix
---
A park that keeps a computer with a synced folder now waits at most 15 s (`FINAL_SYNC_MS`, the final sync's bound) for the folder's own sync, which lands what was written since the final sync. If that sync does not land in time, the park keeps nothing and the computer is released as at the run's end. Before, a sync that never answered held the park. This applies to synced folders only. An Archil-mounted computer's park, which records the folder's modes and links, is still bounded by that recording's own 60 s limit, as before.

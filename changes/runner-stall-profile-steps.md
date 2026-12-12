---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
A runner's `runner_stall_profile` line now says what was under way when its loop was held: the hold's length (`held_ms`), and two snapshots taken on the runner's own thread, the last one before the hold (`before_`) and the first after it (`after_`). Each names the open folder steps (`steps`: up to five, each `run:step:bytes`, where a sync's bytes are what it has taken of its byte budget, each body's size at its header), how many are open, and the runner's resident, heap and outside-heap memory in MiB. The busiest functions are named as before. A FolderSync's sync takes a `taken` callback, told those bytes at each change.

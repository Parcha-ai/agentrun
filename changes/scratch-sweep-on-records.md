---
packages: @parcha/agentrun-serve
kind: fix
---
A run's scratch folder on a runner (its CLI's working directory) is swept whole at each claim's start and end, so nothing a CLI or any writer left there reaches the run's next claim. Which claim still needs it is the store's word, never a folder's name: a later claim keeps it only while the store records a runner on the run at that claim's epoch and its folder is laid. The store moves a run's epoch on by one when the run ends or parks, so an epoch above a claim's no longer keeps the folder by itself.
- A claim's start and every sweep take a hold on the run's scratch shared by every runner on the data directory (`<data>/scratch-holds`), and read the store under it: a follow-up claimed on another runner while a sweep runs lays its folder only once the sweep has let go.
- Folders a CLI left read-only (0555) or closed (0000) are made removable through the handle the sweep opened on them, and go with the rest. A link is removed, never followed.
- A claim whose scratch cannot be swept before its harness starts, or whose hold another claim or sweep keeps past a minute, is refused: the run fails in words and is not taken up again. A run in a process of its own sweeps nothing itself: its runner sweeps before the process starts and after it ends.

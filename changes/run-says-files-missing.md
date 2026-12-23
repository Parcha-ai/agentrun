---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run now says when the last copy of its files out of its computer did not land. That copy is made as the run ends or pauses; when it failed or ran out of time, only a line in the run's activity said so, and the run read looked like any other completed run. `GET /runs/{id}` now has `folder_sync_failed` on such a run: `reason` (`timeout`, `computer_gone` or `failed`), `message`, the same in words, and `at`, when it failed, which tells a follow-up's turn from an earlier one's. Files written in the computer since the copy before it may be missing from the run's folder. The run's status, result and error stay its own, and nothing is run again. The field is absent when every such copy landed.

A run that keeps its computer at a pause makes a second copy just before it. When that one failed, nothing said so; now the activity and `folder_sync_failed` do. A run with learning on read as completed before its last copy was made; its files are now copied before it reads as ended, so a missing `folder_sync_failed` can be trusted from then on.

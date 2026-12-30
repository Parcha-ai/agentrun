---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
Each save of a run's folder that fails is one line on the runner's log, in the middle of a run as at its end: `event=folder_save_failed` with the run, the computer's provider and a code (`limit`, `gone`, `refused`, ...), never a path or a provider's words. It counts synced and mounted folders alike. A save that lands on its second try writes none. In `@parcha/agentrun-computer`, a provider's `connect` takes `onSaveFailed`, told the code of each failed save of a mounted folder.

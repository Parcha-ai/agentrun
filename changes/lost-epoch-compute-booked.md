---
packages: @parcha/agentrun-serve
kind: fix
---
Computer time a claim held, but whose run's ledger refused to book it (the claim lost the run, so its epoch was no longer the run's), is no longer dropped. Each refused stretch is kept as owed on its computer, with the prices it was booked at (store table `computer_owed`; Postgres migration 0044, additive; a SQLite runner waits for a server that has made it). The run's next claim books it on the run's ledger once its cap can judge, and again at its settle, with the refs and prices the lost claim's steps had. A stretch refused after its run has ended is not kept: it's said on the log, as before. So any part already booked opens no new step, and the stretch is counted once. Its time is then added to the computer's booked time. Before, it was said on the log (`compute_spend_unbooked`) and lost: the provider was paid for time no run was charged for.

---
packages: @parcha/agentrun-serve
kind: fix
---
Computer time a claim held, but whose run's ledger refused to book it (the claim lost the run, so its epoch was no longer the run's), is no longer dropped. Each refused stretch is kept as owed on its computer (store table `computer_owed`; Postgres migration 0044, additive), and the run's next claim books it on the run's ledger once its cap can judge, again at its settle, with the refs the lost claim's steps had. So any part already booked opens no new step, and the stretch is counted once. Its time is then added to the computer's booked time. Before, it was said on the log (`compute_spend_unbooked`) and lost: the provider was paid for time no run was charged for.

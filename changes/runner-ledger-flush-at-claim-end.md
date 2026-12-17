---
packages: @parcha/agentrun-serve
kind: fix
---
A runner now finishes writing its ledger of a run's paid steps before it gives the run's claim back. A settle on that ledger is written in the background, and nothing waited for the write when the claim ended (a release, a park, a hand-back, a stop or a lost lease), so the run's next claim could read the ledger first and the late write was then refused: a step settled with its cost still to be reported lost the receipt its report is matched to, and a computer's last stretch, settled as the claim let it go, was given back at $0. The claim's release now waits for those writes, for at most its release margin (`releaseMarginMs`, 5 s by default). A write that takes longer is logged (`event=runner_ledger_unflushed`) and the next claim counts its step at its hold, as after a crash. A release with nothing left to write waits for nothing.

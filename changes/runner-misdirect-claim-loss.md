---
packages: @parcha/agentrun-serve
kind: fix
---
A runner whose claim on a run was superseded, while its ledger row was still in memory, now answers a child's report acknowledged on another priced receipt with the claim's loss, as any other write from that claim does, and logs nothing. Before, it returned no amount and logged one misdirected-charge line for a run it no longer held. Nothing it wrote or billed changes.

---
packages: repo
kind: docs
---
The recovery models state reads whose admission the driver takes back. `spec/receipts/Receipts.tla` adds a read cut in process and taken back in one commit, a read a resume meets mid-read taken back and admitted again, and a cut read's late answer dropped, with two properties: only a read's admission is taken back (`I11_OnlyReadsTakenBack`), and a read goes out again only after its admission was taken back (`I12_ResentOnlyAfterTakenBack`). "One dispatch per key" becomes one dispatch per admission and per write. Seven new guard mutants TLC must catch, including a resume that sends an unknown read without taking it back, a late answer that completes a taken-back read, and a take-back after a stop or a failed commit. `spec/lean/AgentRunRecovery/Frozen.lean` proves the same for every number of steps and crashes (`only_reads_taken_back`, `read_resent_only_after_taken_back`, `one_dispatch_per_write`), with witnesses that both ways back are reached.

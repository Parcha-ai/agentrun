---
packages: @parcha/agentrun-serve
kind: feature
---
`agentrun-serve migrate --plan` shows the pending SQL when checks pass. Add `--json` for a read-only plan with ledger and build digests, the runner floor and outstanding validations. A gap in the ledger now stops migration and store open. After commit, `migrate --json` exits 3 if validation remains. Run it again to retry even with no pending files.

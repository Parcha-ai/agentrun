---
packages: repo
kind: ci
---
The two real-CLI peer-check tests that refuse the CLI's own request now and then on a loaded host are skipped until the check handles a child's fork-to-exec window (#4555).

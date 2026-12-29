---
packages: @parcha/agentrun-serve
kind: fix
---
Taking over a reopened browser session now counts the session reserve throughout its renewal. A request that would exceed the run's spending cap is refused even if it arrives while the old reserve is being replaced.

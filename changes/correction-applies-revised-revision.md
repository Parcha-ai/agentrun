---
packages: @parcha/agentrun-serve
kind: fix
---
`correction_applies` now follows the revision a revise would rewrite: the workflow's newest revision that takes the run's input. A workflow held at its first check, with its one revise not asked yet, says `after_revise` (it said `waits`, though the next run whose cap covers the revise asks it). When only an older promoted revision serves the job, in place of a newest one that does not take the input, it says `now` (it said `after_revise`, but no revise is ever asked of the older one, and the agent answers the job from the next run on). When the newest revision takes the input but is still in its check while an older one serves, it says `waits`. The `after_revise` sentence in the run's `detail` now reads "the agent answers this job until the next run whose cap covers the revise rewrites its learned workflow".

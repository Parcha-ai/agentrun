---
packages: @parcha/agentrun-serve
kind: fix
---
A completed run whose wake on a pull request passed its `until` with no news of it now says so: `wake_missed: {at, reason}` on the run and in the run lists, with `at` the wake's `until`. Before, its `wake` was gone and nothing told that the wait had ended.

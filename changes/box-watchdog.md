---
packages: repo
kind: ci
---
The release's watchdog also watches `box`: a `box` job it has seen queued for 15 minutes with no runner, once npm has published and every other job has finished, cancels the run so `release-retry.yml` re-runs it. A stuck `box` holds the `box-beta-release` group, and every later release's `box` waited behind it (beta.515 for three hours).

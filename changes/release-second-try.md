---
packages: repo
kind: ci
---
A release whose first attempt fails asks for its second try itself: its last job, `second-try`, dispatches `release-retry.yml`, which re-runs the failed jobs once. GitHub starts no `workflow_run` workflow for a run `GITHUB_TOKEN` started, as every release is, so the re-run never came. `release-retry.yml` is started by a dispatch alone now.

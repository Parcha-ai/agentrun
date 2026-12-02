---
packages: repo
kind: ci
---
The release gate (`scripts/release-ci-gate.mjs`) accepts the merge queue's `ci.yml` run of the tagged commit once `main` holds that commit, with the same required checks, so a release no longer waits for the push run that tests the same commit again (25 to 32 minutes for the last two). When the queue's run is missing, red, still running, or of a group the queue dropped, the push run on `main` decides, as before.

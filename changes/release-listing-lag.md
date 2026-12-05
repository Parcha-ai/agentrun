---
packages: repo
kind: ci
---
Each release's publish job now shows how long npm took to list each package it uploaded. The upload steps record when npm accepted each upload, the launcher's included. Once every package is verified, a table in the step summary sets that time against npm's own time for the version, slowest first. `.release/listing-lag.json` in the release's evidence holds the same rows, so lags can be compared across releases. It only measures: a lag that can't be read leaves a warning and never fails the release.

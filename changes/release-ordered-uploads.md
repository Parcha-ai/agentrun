---
packages: repo
kind: ci
---
Releases overlap in the publish job. It holds no concurrency group: a newer release's verify job waits until every older release has uploaded its release packages, not for its launcher, which waits minutes for npm to list its pins (beta.101 waited 564 s for beta.100's). The launcher's upload is its own step, which waits for every older release's launcher step to end first (`release-cut.mjs --wait-for-older-launchers`), so `latest` only moves forward. After the verification, a launcher published as `latest` reads npm's `latest` back; if an older version holds it, the step fails and names the `npm dist-tag add` an npm owner runs.

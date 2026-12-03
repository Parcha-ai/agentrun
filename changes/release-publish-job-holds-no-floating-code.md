---
packages: repo
kind: ci
---
The release's npm publish job no longer runs code resolved fresh from the registry while it holds the npm OIDC token. A new `verify` job builds the archives and runs every check, including the clean consumer install, with no token and no environment secret, and hands the archives to `publish`. `publish` installs only npm at an exact version, runs actions pinned by commit, and publishes those archives. A new `fresh-install` job, again without the token, installs the published packages from the registry. The jobs the `npm-release` environment holds still ask for one approval together, now once `verify` has passed, so `pypi` and `box` start after it. `scripts/check-workflows.mjs` now also refuses a workflow that can hold an OIDC token (`id-token: write`) and runs an action by a tag or a branch, not by a full commit SHA.

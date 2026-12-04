---
packages: repo
kind: ci
---
The release's publish job uploads the launcher, `@parcha/agentrun`, alongside every other package. It goes up under a holding tag that nobody installs from (`release-<run id>`), so npm lists it while it lists serve instead of after. The next step waits until npm lists the launcher and every release package its install needs (`scripts/verify-published.mjs --pins --self`), then the older releases' launcher steps as before. Then it moves the launcher's own tag (latest, next or superseded, as its check picked) to the version with `npm dist-tag add`, and removes the holding tag. npm showed a moved tag in about 6 seconds in beta.136 and beta.137; listing the launcher took 2.5 to 4 minutes after serve.
- A re-run that finds the launcher on npm with no record of its tag moving moves the tag again: the dist-tag pick and the wait for older launchers still apply, and nothing is uploaded twice.
- npm's package page shows the README of the last launcher uploaded as latest: a moved tag carries no README.

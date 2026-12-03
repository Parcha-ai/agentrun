---
packages: @parcha/agentrun-serve
kind: feature
---
The server image lays each package from the archive the release publishes to npm, so it runs the files a `npm install` gets and no others. A release's image takes the archives its `verify` job checked; a build from a checkout packs the same list in the Dockerfile's `pack` stage. The image no longer holds the packages' sources and tests, the unpublished bench package, or the repository's `scripts/`: only `is-main.mjs`, which `dial-conformance.mjs` imports, stays at `/opt/agentrun/scripts`. It still holds the docker helpers, `scripts/dial-conformance.mjs` and `scripts/bake-harnesses.mjs` under `packages/serve`, the fixture daemon and `phoned.jar`. A derived image that read anything else under `/opt/agentrun` takes it from a checkout.

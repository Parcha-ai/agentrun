---
packages: @parcha/agentrun-computer
kind: fix
---
A computer whose network is an allowlist (its way out is init's egress relay) now tells its programs `NODE_USE_ENV_PROXY=1` beside the proxy variables. Node's own fetch reads `HTTPS_PROXY` only with it set, so before this, Corepack (`corepack pnpm`, a `packageManager` pin) and any script's `fetch` resolved the registry's name themselves and failed with "could not resolve registry.npmjs.org", though npm itself got through. A computer with no egress relay gets neither, as before. The variable is computerd's, so it takes effect with the daemon a computer runs, and needs no new box image.

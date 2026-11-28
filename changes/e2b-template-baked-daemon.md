---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
An E2B computer started from a template the operator names (`AGENTRUN_E2B_TEMPLATE`) uses the computerd the template carries at `/opt/agentrun-baked/computerd-<sha256>` instead of uploading one, when its bytes read back as this server's daemon (about a second off each create). Any other copy, or none, is uploaded as before, and install holds either to the same sha256. `packages/serve/scripts/build-e2b-codex.mjs` now bakes the daemon in, and names the template by the daemon's sha256 too. The box template carries none, so a create from it makes no extra call.

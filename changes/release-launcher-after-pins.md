---
packages: repo
kind: ci
---
The release's publish step publishes the launcher, `@parcha/agentrun`, only once npm lists the serve it pins exactly and every release package that serve's install needs. Every other package still goes out at once. Published with them, the launcher reached `latest` before serve was listed, and `npx @parcha/agentrun` failed with ETARGET for everyone until it was: 6 minutes 8 seconds in beta.84. `scripts/verify-published.mjs --pins` is back, and only the launcher's publish runs it.

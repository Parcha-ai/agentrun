---
packages: @parcha/agentrun-workflow-ui
kind: ci
---
`@parcha/agentrun-workflow-ui` is held again (`"private": true`) until npm's trusted publisher for it accepts the release workflow. Releases beta.589 to beta.600 uploaded every other package, then npm refused this one with `ENEEDAUTH`, so none of them tagged the server image (`ghcr.io/parcha-ai/agentrun-server:<tag>` and `:beta`), published the chart or created the GitHub release. The release's publish step now asks npm's OIDC exchange for each package it would upload before it uploads any (`scripts/npm-trusted-publisher.mjs`): a package npm refuses, or a check that could not ask, stops the release with npm's answer and nothing published. docs/releasing.md says how to lift the hold once an npm owner adds the publisher.

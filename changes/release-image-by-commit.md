---
packages: repo
kind: ci
---
The server image of a release can be deployed as soon as it is built: `ghcr.io/parcha-ai/agentrun-server:commit-<sha>`, tagged about nine minutes after the release's tag and before npm publishes anything. The release's own tag and `:beta` still wait for npm, and name the same digest.

---
packages: @parcha/agentrun-serve
kind: fix
---
`GET /v2/capabilities` says `features.messages.said` and `features.messages.learn` are true only while every live runner's build knows the field: a release of 0.1.0-beta.64 or later for `said`, of 0.1.0-beta.70 or later for `learn`, or a canary of the server's own build, by the version on each runner's presence row. The runner that ends a run reads both fields, not the server, so during a deploy that rolls the server before its runners (a server with `--no-runner`) an earlier runner kept a message's whole `content` in the run's learning while the server still offered the fields. A runner whose row went stale does not count, and with no runner there both stay true. Hosts that check the flags before sending `said` or `learn: false` now hold off until the roll ends.

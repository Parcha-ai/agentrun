---
packages: @parcha/agentrun
kind: fix
---
`runs message --wait` and `runs wait --message` end with the reason on stderr, nothing on stdout and exit code 6 also when the message's refusal is first seen as `--timeout` is up.

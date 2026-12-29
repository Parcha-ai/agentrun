---
packages: @parcha/agentrun-computer
kind: fix
---
`build:daemon` prints a final error line naming the Go version from `packages/computer/daemon/go.mod` on `PATH` and the command to run again when Go is missing and the published daemon cannot be fetched from npm.

---
packages: repo
kind: ci
---
The message-at-cancel tests of `packages/serve` wait less: they wait for a message to reach the program where they slept a fixed time, and take shorter runner intervals, with the same cases and assertions.

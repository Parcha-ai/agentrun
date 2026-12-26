---
packages: @parcha/agentrun-serve
kind: ci
---
The test that five failed firings in a row turn a trigger off runs again. Its firings now fail because the server does not run the agent's harness, and after the restart it waits for one new `trigger.failed` message instead of a fixed time.

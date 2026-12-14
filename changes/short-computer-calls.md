---
packages: @parcha/agentrun-serve
kind: docs
---
The `computers_call` listing and `computers_search` now explain the 55-second answer budget. For longer work, use `computers_exec`. Clients with MCP Tasks follow the task with `tasks/get`. Other clients use `process.wait` and `process.read`.

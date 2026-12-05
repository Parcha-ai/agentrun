---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-acp
kind: fix
---
A run's own process starts about a fifth faster: its imports no longer reach the HTTP server, the runner's main module, the MCP server SDK, the ACP adapter or secretlint. secretlint loads in the background once the process's imports are done, and the first key scan waits for it. A scan whose secretlint failed to load throws, so a checkpoint that scans refuses; it never reads the failure as "no keys". `@parcha/agentrun-harness-acp` exports `./harness-facts`, the goose, cursor and agy facts without the adapter.

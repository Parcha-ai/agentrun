---
packages: repo
kind: ci
---
The package gate also accepts cross-spawn GHSA-m6qr-m48x-3xhh (published 2026-12-04: on Windows, backslashes before a double quote can inject an argument), under the same exact pin and until the same date as GHSA-ghv9-86vm-4v8m. pi-coding-agent and pi-mcp 1.5.2 pin cross-spawn 7.0.6, inside both advisories' ranges, and both are fixed in 7.1.0. A copy that any other package requires still blocks.

---
packages: repo
kind: ci
---
The package gate accepts cross-spawn 7.0.6's GHSA-ghv9-86vm-4v8m (Windows batch-file arguments) until 2026-12-15, and only while @earendil-works/pi-coding-agent 1.5.2 and @earendil-works/pi-mcp 1.5.2, which pin that version, are the only packages that require it; after that date the gate fails and names the exception.

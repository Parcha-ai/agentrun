---
packages: repo
kind: ci
---
The package gate's exception for cross-spawn 7.0.6 now runs to 2026-12-31, not 2026-12-15, the same day as the minimatch and ws exceptions. It covers GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f, which pi-coding-agent and pi-mcp 1.5.2 bring in through their exact pin. All three are Windows-only, and the server runs on Linux. pi 1.8.0 pins the fixed 7.1.2, but moving to it also changes pi-durable's stored journals, so that move is a separate change. The exception still covers only that pinned copy: a cross-spawn any other package requires still blocks.

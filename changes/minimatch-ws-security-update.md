---
packages: @parcha/agentrun-serve
kind: fix
---
`@parcha/agentrun-serve` depends on ws 8.23.1, which fixes GHSA-37g9-w4hg-h9qr: ws before 8.23.0 answers every ping with a pong without bound, so a peer could exhaust the server's memory.
- The package gate accepts two advisories that only an upstream pin brings in, each until 2026-12-31: minimatch 11.0.3's GHSA-cf2h-pxjq-68xw, GHSA-hqmv-qgp3-jx75 and GHSA-c859-jr93-m5j4, which `@earendil-works/pi-coding-agent` 1.5.2 pins exactly; and ws 8.21.0's GHSA-37g9-w4hg-h9qr, which `@earendil-works/chord` 1.5.2 names exactly as an optional peer. After that date the gate fails and names each exception.

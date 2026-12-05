---
packages: repo
kind: ci
---
The package gate accepts cross-spawn's GHSA-w3gc-668g-rf8f, published 2026-12-04, on the copy pi pins, under the existing cross-spawn exception, which still expires 2026-12-15. This copy is 7.0.6, pinned exactly by pi-coding-agent and pi-mcp 1.5.2. The advisory is Windows-only: before 7.1.1, a command that is not a plain program name or path (quoted, or with trailing dots or spaces) is not recognised as a batch file, so its arguments go unescaped. Without it, the consumer-install audit in block mode failed on cross-spawn, which every pull request that changes the lockfile runs. The exception comes out when pi drops the exact pin.

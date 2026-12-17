---
packages: @parcha/agentrun-serve
kind: fix
---
AGY terminals now keep the pane's file and signal rules on Linux hosts that support private loopback listeners. The runner checks network-only support on older hosts.

---
packages: @parcha/agentrun-serve
kind: fix
---
With `AGENTRUN_RUN_WAKES=1` (off by default), the five ended wakes a run keeps are the last five to end. They were the five set last, so a wake that repeated for long could lose its history as soon as it ended.

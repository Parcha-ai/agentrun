---
packages: @parcha/agentrun-serve
kind: fix
---
Media programs are offered only when each live runner that can claim a run has started a jailed script host. Set `AGENTRUN_SCRIPT_JAIL=required` on the runners. Ordinary runs remain available when media programs are unavailable.
Run errors now explain which output paths are allowed. A step refused before submission for lack of room reports `media_failed` with its required hold and available budget.

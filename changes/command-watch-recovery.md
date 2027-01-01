---
packages: @parcha/agentrun-serve
kind: fix
---
A background command saves its last writes even when only a few seconds remain. A command that exits on its own just before a stop keeps its exit status when available. The deadline report names every finished command even when the process list is unavailable. An interrupted handoff releases the mounted computer after the claim expires, and a command that exits while another runs is reported once even if its wake needs a retry.

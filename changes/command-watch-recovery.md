---
packages: @parcha/agentrun-serve
kind: fix
---
A background command saves its last writes even when only a few seconds remain. An interrupted handoff releases the mounted computer after the claim expires, and a command that exits while another runs is reported once even if its wake needs a retry.

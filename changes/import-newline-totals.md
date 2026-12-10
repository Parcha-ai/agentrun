---
packages: @parcha/agentrun-import
kind: fix
---
Home totals count a final line of a JSONL session file once its newline arrives. A readable copy with a newline can supply the request while the original line is unfinished.

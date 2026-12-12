---
packages: @parcha/agentrun-serve
kind: fix
---
The bundled `gambling-jury` and `certificate-check` templates declare a $0.50 per-run budget instead of $0.25. A hosted console refuses a cap under $0.50, so both templates stopped at Preview agent with no field to raise it. A test holds every bundled template's budget at $0.50 or above.

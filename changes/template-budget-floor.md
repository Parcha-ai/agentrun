---
packages: @parcha/agentrun-serve
kind: fix
---
The bundled `gambling-jury` and `certificate-check` templates declare a $1.00 per-run budget instead of $0.25. A hosted console refuses a cap under its $0.50 floor, so both templates stopped at Preview agent with no field to raise it. A test holds every bundled template's budget at the $0.50 floor or above, and these two at $1.00.

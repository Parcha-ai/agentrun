---
packages: @parcha/agentrun-serve
kind: fix
---
If the server cannot read a turn pause, it checks the waiting wake again on the next look so the host can receive it during that pause.

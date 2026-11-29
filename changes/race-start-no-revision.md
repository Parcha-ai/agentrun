---
packages: @parcha/agentrun
kind: fix
---
`agentrun race start` no longer names a revision when it starts each lane's run: the lane's agent was just made, so the run starts on its one revision anyway, and a server that carries no `revision` field on a run start (a hosted one) no longer refuses every lane for it. A lane the server refuses now names the fields it refused, with each reason, after the server's message (`input_invalid: This field is not carried here. (labels: not_set_up_here)`), in the printed lane and on stderr.

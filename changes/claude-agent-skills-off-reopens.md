---
packages: @parcha/agentrun-serve
kind: fix
---
claude-agent's skills rule on a server that serves others now refuses every act that opens a run again, and every body shape at its save.
- A message (a follow-up or a steer), a cap's raise and an approval's answer to a claude-agent run whose agent carries skills, on such a server, answer 409 `agent_not_runnable` at `definition.skills` with the rule's words, and leave the run as it was, instead of being accepted and failing the run at its claim. A trigger's message to such a run is skipped in those words, and such a run is not a trigger's message target.
- A claude-agent body with skills is refused at its create and its update whatever its shape, one bound to an SDK or one that learns through the CLI included: the skills check runs right after the harness allowlist's, before the early return those bodies take. A template apply's dry run of such a package answers the apply's 422 instead of a plan.
- A run's own process reads its runner's finding that its server serves its owner alone only from the value `true`; anything else counts as serving others.

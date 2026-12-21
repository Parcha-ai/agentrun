---
packages: @parcha/agentrun-serve
kind: fix
---
A CLI run whose model request the cap refused for room now parks for a raise even when its harness ends the turn as if it had answered. agy (and any ACP agent) writes the proxy's refusal as its own text, "agent executor error: … refused before it was sent", and ends its turn `end_turn`. The run then read as a turn that said nothing: the server sent its "Your last turn ended without an answer" follow-up into the park it had already journaled, the closed park refused that request too, and agy's error for it became the run's `final_answer` on a `completed` run. The host never saw the run parked, so it could not raise the cap. Now a turn whose pause at the cap landed parks the run (`input_required`, `pending.kind` budget), whatever status its harness gives the turn, and a raise resumes it as on any harness. Runs whose harness ends a refused turn failed (Claude Code, pi) are unchanged.

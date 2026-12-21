---
packages: @parcha/agentrun-serve
kind: fix
---
A Codex or claude-agent run's front token is cut from the run's record as it is written, and from the harness's own log lines. The run's redactors held the token from the moment the front opened, so it was cut from every frame a client of the front is sent. The run's record is kept as the run wrote it, though, and a read of it cuts only the server's own secrets, so a token the run printed (in a model's answer, say) was served whole on the run's timeline and in `GET /runs/{id}`'s `result.final_answer`. The token is now carried for the run as the run's 1Password token is, in the runner and in a run's own process, so the record holds `[redacted]` in its place.

A harness's own log lines (a line its CLI writes on stdout that is not part of its protocol, for one) are cut by the run's redactors too, after the environment's key-shaped values. In a run's own process its runner already cut them; in the runner they went to the runner's stderr cut only of the environment's keys, so a value the run holds, its front token among them, reached that log whole.

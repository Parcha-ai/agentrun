---
packages: @parcha/agentrun-serve
kind: fix
---
A Codex or claude-agent run's front token is cut from the run's record as it is written. The run's redactors held the token from the moment the front opened, so it was cut from every frame a client of the front is sent. The run's record is kept as the run wrote it, though, and a read of it cuts only the server's own secrets, so a token the run printed (in a model's answer, say) was served whole on the run's timeline and in `GET /runs/{id}`'s `result.final_answer`. The token is now carried for the run as the run's 1Password token is, in the runner and in a run's own process, so the record holds `[redacted]` in its place.

---
packages: @parcha/agentrun-serve
kind: fix
---
A run waits for a computer that its provider will not start just now. That covers a provider with none free, one that does not answer, and one that takes no more requests for a moment.

- The turn asks again after about 30, 60 and 120 seconds, whether the computer is needed as the run is taken up or at a tool call.
- The turn goes on from the answer it had. A refusal costs no further model request, and the call that needed the computer is told that nothing of it was done.
- After the last wait the run fails with `computer_unavailable`. A run that has set a wake on itself rests instead, and its next wake or message opens it. A message still waiting then is refused, in words that say to send it again. A wake or a team's message that waits then is told when the run next goes on. It rests in the same way when the computer of an earlier turn has not ended in its time.
- A stop or a cancel ends the wait at once.
- `GET /v2/runs/{run_id}` has `computer_wait` while the turn waits: `reason` (`capacity`, `unreached` or `rate_limited`), `since` and `next_try_at`. `features.computer_wait` says that the server has it.
- A first start refused for another reason, such as a key or a setting, ends the run at once.

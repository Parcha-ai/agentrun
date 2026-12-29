---
packages: @parcha/agentrun-serve
kind: fix
---
The message check holds tighter:
- **Seal over the ask.** A runner apart takes the relay's `message_check` verdict only when its seal covers a digest of the ask as the runner made it: its id, run, agent, workspace, person, labels, source, text, and its probe flag exactly as stored. An ask rewritten in the store before the relay answers it gets a verdict that the runner's own ask takes as unjudged.
- **Missing row fails closed.** A runner whose environment sets `AGENTRUN_MESSAGE_CHECK=1` treats a missing judge row, or one that says the check is off, as unjudged. It no longer treats that as nothing to check.
- **One reading of the switch.** A runner reads `AGENTRUN_MESSAGE_CHECK` as the server does: `1` is on; unset, empty or `0` is off. Any other value refuses the runner's start, as it refuses the server's.
- **Caller header on an attach.** An attach that names a person (`AgentRun-Caller`) in a shape the HTTP routes would refuse, or that the run's session could not be told, is refused 400 before any probe. So is one sent on a console key or session.
- **What is written.** A message's `content` and `said`, and a client's turn, are written in one cut of every value the host's text was cut of (those read before the check, and those read again as its text is made) and of those the run holds when written. A held value that overlaps one handed in between leaves no part of either. What is written shows nothing the host's text did not: a write whose cut spares text the host was sent cut whole (a value held meanwhile in the spelling that withheld it) is 503 `unavailable` (`message_check_unanswered`), nothing written. A client's turn whose run's seal stops opening meanwhile is refused 409 `withheld` in the error envelope.
- **Withheld turn in its envelope.** A client's turn to a run whose seal does not open here is refused 409 `withheld` inside the error envelope a POST would answer.
- **Run read again.** A message checked by the host is written to the run as it is once the host answered. A run whose agent was archived in the meantime takes no message.
- **Answered as what happened.** A steer whose run ended after it was read is answered `follow_up` when the reopen takes it.
- **Probe cache sweep.** Allowed probes are swept once they are past their 60 s, at most once in that time. A person with a probe in flight is never swept.

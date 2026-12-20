---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: feature
---
A server with a launch hook can put each person's message to the hook's host before writing it: kind `message_check`, signed like the hook's other asks, with the run, its agent, its workspace, the person, the run's labels, where the message came from and its text. The text is cut of what the run holds first. The host answers `{"verdict": "allow"}` or `{"verdict": "refuse", "message", "category"}`. A refusal is 403 `message_refused` in the host's words. No answer within 10 s, a 4xx or 5xx, or an answer that is not a verdict is 503 `unavailable` (`details.reason` `message_check_unanswered`). Nothing is written either way, and no turn starts. It is turned on with `AGENTRUN_MESSAGE_CHECK=1`, which needs the launch hook. That variable is an operator's switch for deploy order, not a run API setting: set it only once the host behind the hook answers `message_check`, since a host that doesn't know the kind would refuse every message. Unset or 0, nothing changes. `capabilities.features.message_check` says whether it is on.
- Every turn a Codex client sends on a run's session (`GET /v2/runs/{run_id}/attach/codex`) is checked, and so is every `POST /runs/{run_id}/messages` a console key or console session sends. A message a server token sends is never checked, with or without `AgentRun-Caller`: that is the backend in front of the server, which checks its own. A refused TUI turn's JSON-RPC error carries the error envelope as its `data`.
- A runner apart asks through the server's relay. The relay seals each `message_check` verdict for its ask under a key made from the server's seal key, and the runner takes only a verdict that opens under its own. A verdict written into the store by anything else is unjudged.
- On a server with a launch hook, an attach a server token makes for a person (`AgentRun-Caller`) whose `AgentRun-Caller-Role` is not `owner` or `staff` is a member's. A missing or unknown role counts as a member.
  - The attach is refused 403 while the check is off, and while the host refuses a probe for that person.
  - It is refused 503 while the host doesn't answer the probe within 3 s.
  - An allowed probe is kept for that person alone for 60 s, and forgotten at any verdict on one of their messages that isn't an allow.
  - Owners, staff, console keys and sessions, and a server token that names no person attach as before. A server with no launch hook attaches as before.
- The attach tells the run's session which person it is for, so each turn is checked as theirs.

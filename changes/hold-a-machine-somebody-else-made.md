---
packages: @parcha/agentrun-serve
kind: feature
---
The server can reserve a machine that somebody else made for one run, and ask its host for it when it does not run. Nothing reserves one yet. A second run that names the machine is refused until the first has ended or is cancelled. A run that waits for a person, or whose turn was stopped, has not ended. The record says whether the run works on the machine right now, and when the machine last answered, so its owner knows when it may be paused. AgentRun never wakes such a machine: a run that finds it paused or stopped asks the launch hook's host, with the new kind `computer_needed`, every 15 seconds for 10 minutes at most. The host answers `{"verdict": "ready"}`, `"waiting"` or `"gone"`.

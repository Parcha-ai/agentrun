---
packages: @parcha/agentrun-serve
kind: feature
---
For a server with run wakes on (`AGENTRUN_RUN_WAKES=1`, off by default) and a launch hook:

- The hook's host can answer about a run's own wake: `"wake": "keep"` has it asked again later with no failure counted, `"unrun"` has it fired again under a new `firing_id`, `"rest"` and `"end"` turn it off in the host's words. The wakes of a run that are due together are one message.
- Only a run's own wake opens a completed run again. Any other trigger's message to one fails, as with the setting off.
- A completed run whose newest wake came due and opened no turn says so, with a hook or without: `wake_missed: {at, reason}` on the run and in the lists, until the run goes on. The console's run page, runs list and Triggers page show it.

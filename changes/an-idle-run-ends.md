---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
A run left with nothing to do for 10 minutes in a Claude Code, Codex or Pi terminal now ends, and reads `completed`, instead of pausing. The terminal stays open. The next message, typed there or sent from anywhere else, goes on with the same run, its conversation and the files its folder keeps. A run with a background command, a question open or a person at its desktop stays open as before. A trigger that writes to a run with its terminal left open finds it ended after those 10 minutes, and is refused where the server does not open ended runs for it. Grok Build and Muse Code still pause.

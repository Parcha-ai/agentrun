---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
A run left with nothing to do for 10 minutes in a Claude Code, Codex or Pi terminal now ends, and reads `completed`, instead of pausing, when its last turn completed and it was handed no key or sign-in of its own, as on a server that holds the model key itself. The terminal stays open. The next message, typed there or sent from anywhere else, goes on with the same run, its conversation and the files its folder keeps. A run with a background command, a question open or a person at its desktop stays open as before. A run that was handed a model key, a tool's key or sign-in, a 1Password token or a model login still pauses, and so does one whose last turn was stopped with Esc, one nobody has written to yet, and every run in Grok Build or Muse Code.

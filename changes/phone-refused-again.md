---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A phone whose connection is refused is asked for a new one once. A phone that stops answering without a word is noticed within 35 seconds and connected to again, so a call on it no longer waits for ever.

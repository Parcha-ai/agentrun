---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: docs
---
Agent creation and the scheduled-report recipe tell authors of an agent that a trigger or schedule runs to say, in its instructions, how every run ends: with the output schema's JSON block also when a tool failed or nothing new turned up, reporting only what the run's tool results show, and without stopping mid-run to announce a plan or ask a question. The recipe no longer says the instructions need not spell out the JSON. Creation skill release 2.4.0.

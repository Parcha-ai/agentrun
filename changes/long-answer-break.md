---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A model answer that breaks off 9.5 minutes or more after its request left for the provider is not asked for again: its connection dropped, or its stream closed with no final event. The turn ends failed with `model_answer_broken` ("The model's answer broke off after 10 minutes, before it was finished. It was not asked for again. Ask for a shorter answer or split the task."), on pi, Claude Code and Codex, and for a subagent's request too. Before, the same answer was asked for again from the start, up to 8 times on pi, and paid for each time. What the answer had written stays in the timeline, and a call it had not finished never runs. A break before 9.5 minutes is asked for again as before, and a stop, a cancel, a cap or a runner's shutdown ends an answer as before. A real network break in an answer that old now ends the turn too, also in a job nobody is watching.

---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A pi run summarises its conversation by the window its model runs on. It used to leave 16,384 tokens free and keep the last 20,000 whatever the model, so a model of 32,000 tokens was summarised before nearly every step, each summary paid and freeing next to nothing. Now a quarter of the window stays free (64,000 at most) and 15 percent is kept (40,000 at most): 32,000 is summarised at 24,000, 128,000 at 96,000, 272,000 at 208,000. A summary is no longer started ahead of that point in the background, where one the run never used was still paid: the run waits while it is made. No model's window changes.

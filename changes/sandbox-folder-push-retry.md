---
packages: @parcha/agentrun-serve
kind: fix
---
A sandbox that stops answering while the run's folder is pushed into it no longer ends the run. When the first sandbox of a claim, started at the run's first tool call that needs it, times out or loses its connection during that push, it is deleted and one new sandbox is made, under a create request of its own, and pushed the folder from the start. The tool call's command runs once, on the new one. No second sandbox is made when the first one's delete fails, when the run was stopped or another runner has it, or for any other failure (the disk's, a refusal, a folder that does not read back, a set-up step after the push); those end the run as before.

A failed run's `error.message` now says why the run ended. It was the run's newest model error when there was one, so an error the run had gone on from (an earlier turn's, a subagent's) hid the real cause, such as a sandbox that could not start. It is now the run's own end summary; the model error is served when the run ended on it and the summary gives no reason of its own, so a provider's refusal that ends a run still reads in the provider's words. A workflow run's error is unchanged.

---
packages: @parcha/agentrun-dsl
kind: fix
---
A map or a parallel that stops on a call's failure (a tool that answered with its failure, such as `pdf_pages: no file inputs/no-such-file.pdf ...`) now fails in that call's words. A sibling call it cut before its effect settled used to be reported in its place: `call node "call" did not settle before cancelled; its effect outcome is unknown and must be reconciled before retrying (1 sibling effect is uncertain; ...)`, which named a call the stop had cut, not the missing file. An effect cut by the structure's own stop is now read as stopped, like an abort or a decision its provider reports `aborted`, and counted after the failure's words as uncertain: `pdf_pages: no file ... (2 sibling effects are uncertain; reconcile each effect before retrying)`. The error's `errors` and `cause` keep the same shape, with the call's failure first.

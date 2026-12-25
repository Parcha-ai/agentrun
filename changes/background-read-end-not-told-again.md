---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-claude
kind: fix
---
A later claim of a run no longer tells the model that a background process ended when `bash_output`, `bash_signal` or `bash_list` had already answered it so. On pi the call's result keeps which ends its answer said. On a CLI harness the turn's end keeps them, and only when that turn completed. An end is still told when its turn was lost, stopped, failed, cut at the output limit or at a question to the person, or had a request refused. It is also told when the harness was started again during the turn or gave up waiting for the answer. A new optional `SessionIO.answerLost` is how an adapter says so. It is also told when a sub-agent, a tool's nested call or a script read it, when the answer was cut to fit, and when it was read before this change.

---
packages: @parcha/agentrun-serve
kind: fix
---
A run's view no longer re-reads its whole input on every poll. Whether the input is served (its cut leaves it as given, and the person scrubber cuts nothing of it) was kept by the input's text, so each read serialized and digested the input to find the verdict, and each read of the run's cut gathered and digested every text the person sent. A run's input never changes once its launch is written, and its messages are only added, so the verdicts are now kept by run (and by the held value set, which still moves when a message adds a value or a key rotates), and the person's texts are gathered again only when the run's message count or last message id moves. What is served is unchanged. On a server under a steady poll of runs with inputs of a few hundred kilobytes, this is the time the event loop spent re-reading them.

---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A Grok Build session no longer goes on from half a summary. Near its model's context limit Grok asks for a summary and goes on from it, and it took one cut at its output limit as whole, so the person's task could be missing from every step after it. The summary's text now reaches Grok only once the model ended it by itself. At any other end Grok gets no text: it asks for a shorter summary, then goes on from its own transcript of the conversation, the middle of long messages left out. An unfinished summary asked again in the same words is refused unsent, so a message pays for two at most. Each request sent is booked as billed.

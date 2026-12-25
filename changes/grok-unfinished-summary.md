---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A Grok Build session keeps its conversation when its summary of it does not finish. Near its model's context limit Grok asks for a summary and goes on from it alone, and it took one cut at its output limit as whole, so the person's task could be missing from every step after it. The summary's text now reaches Grok only once the model ended it by itself. Any other end hands on no text: Grok asks again, up to three times in a message, and goes on with its conversation whole. Each request is booked as billed.

---
packages: @parcha/agentrun-serve
kind: fix
---
A capped run can keep calling tools when the last bill leaves enough for another step and an answer. The estimate counts the tool results and script output the model reads. If the size is unknown, the run keeps the original estimate.

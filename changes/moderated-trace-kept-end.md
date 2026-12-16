---
packages: @parcha/agentrun-serve
kind: fix
---
A pi run stopped by the model provider's content filter now ends its `invoke_agent` span `moderated` when its runner stopped after keeping the job's end and before writing the run's end, and the next claim ends the run on that kept end. Before, that claim's span ended `run-failed`. The model error is read from the run's journal, from before the kept end, and held for the trace alone. The end written, the journal and the run read are unchanged.

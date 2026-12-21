---
packages: @parcha/agentrun-serve
kind: fix
---
A pi run stopped by the model provider's content filter now ends its GenAI trace's `invoke_agent` span with `error.type` `moderated`, matching the run's served error code, in the runner's process and in a run's own process. Before, its span ended `run-failed`, because a pi turn fails with no words of its own and the provider's words stay in the run's journal. The run read, the run's error, its journal and the end a run's process posts are unchanged. The span keeps its error status, and any other model error still ends it `run-failed`.

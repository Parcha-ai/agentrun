---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose answer was cut at the model's output limit, or at the output its cap left, now serves the text the model wrote as `result.final_answer` (`output` null), as a run its spend cap ended already does. Before, its `result` was null and the written answer was thrown away. The run still reads `failed`, with `run_failed` in the cut's words, so a caller never takes the cut text for a finished answer.

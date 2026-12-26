---
packages: @parcha/agentrun-serve
kind: fix
---
A question an agent asks a person in the same answer as other tool calls now waits for the person. The other calls finish first, each once; then the run waits, nothing more is asked of the model, and the person's answer is its next message. Before, the run could go on and end without the answer. Several questions asked in one answer are all shown in the run's `pending.question`, where only the last one was.

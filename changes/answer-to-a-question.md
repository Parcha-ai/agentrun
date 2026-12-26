---
packages: @parcha/agentrun-serve
kind: fix
---
A person's answer to a run's question (`ask_person`) reaches the model, and it reaches it once. The run then goes on by itself, and what it held open for the person is let go. Before, in rare cases, a run could wait or end without having read the answer. This holds for every harness.

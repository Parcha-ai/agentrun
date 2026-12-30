---
packages: @parcha/agentrun-serve
kind: fix
---
A terminal that attaches to a pi run while an answer is being written now shows the text so far and grows from there. Before, it showed nothing of that answer until it was whole. This includes the first answer of `agentrun pi --task`, and a terminal that reconnects.

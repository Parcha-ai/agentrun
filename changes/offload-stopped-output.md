---
packages: @parcha/agentrun-serve
kind: fix
---
A command stopped at its second computer's time limit is read only once its end is seen, so the last lines it wrote are in the answer and the log. Where no end is seen within 10 seconds of the stop, the answer says that the end of the output may be missing.

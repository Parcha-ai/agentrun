---
packages: @parcha/agentrun-serve
kind: fix
---
A computer whose connection stands but answers nothing is noticed. When a call goes unanswered for 30 seconds the run asks the computer for a sign of life, and again 30 seconds later. If neither ask is answered, it opens a second connection to the same computer, which takes the first one's place only once the computer answers on it. A command that was running gives its output and its end over the new connection and is never run a second time; a call that may have changed something says that no answer came and that it may have run. A save of the run's folder that was under way then is made again whole, and never counts as done. A computer is never given up for its silence alone, and a busy one that answers late is left alone. The log says `computer_silent`, with the kind of the call, its seconds and whether the computer answers, and `computer_silent_over` when that call ends.

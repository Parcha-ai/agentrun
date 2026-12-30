---
packages: @parcha/agentrun-serve
kind: feature
---
An agent's sandbox, desktop or phone can now be kept for some minutes after a turn. Set `computer.keep_minutes` (1 to 10) and a message sent within that time, after a turn that completed or one you stopped, goes on on the same computer: the files outside the run's folder, what was installed and the programs left running in the background are still there. The run reads completed or stopped as soon as before. A cancel or a delete lets the computer go, and a failed run keeps nothing. Your provider bills the kept time; the run's cost and cap do not count it. Off unless set.

---
packages: @parcha/agentrun
kind: fix
---
In `agentrun pi`, a line that only begins with `/quit`, `/help` or another of the terminal's commands goes to the run as a message instead of running the command. A long paste reaches the run whole when sent with Alt+Enter, recalled with the up arrow or kept in the editor beside a refused message. After a reconnect that shows your message, the terminal says the run has it instead of warning that it may have taken it.

---
packages: @parcha/agentrun
kind: fix
---
An open `agentrun claude` terminal now stays while its run waits for you, was stopped or has ended. It used to close itself with "Attaching a terminal to this run was refused (404)." or "run ... ended".
- When the agent asks a question, the terminal shows it, and your next message there is the answer.
- When a call waits for your approval, the terminal says so and comes back by itself once you have answered in the console. A message typed meanwhile is refused in words.
- When the run ended while the terminal was away (a closed laptop, a lost network), or was stopped from outside the terminal, it says so, shows an answer it missed, and your next message there goes on with the conversation.
- A run that failed, was cancelled or expired still closes the terminal, as does one that waits at its cap.

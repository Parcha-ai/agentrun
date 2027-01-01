---
packages: @parcha/agentrun-serve
kind: fix
---
The team tool now refuses a message to a worker if it exceeds 20,000 characters including the sender line and blank line. The error gives the length and suggests shortening or splitting the message. A refused message does not count against the team's allowance.

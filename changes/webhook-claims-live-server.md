---
packages: @parcha/agentrun-serve
kind: fix
---
A server that starts while another one on the same store is still sending a webhook or Slack message no longer sends that message too. It leaves the message to the server sending it, and takes it up only once that try's claim runs out (a minute at most). A server that stops hands back the messages it was sending, so the next one sends them at once. Every server also looks once a minute for messages left by one that went down. Servers on one store also send to the webhook as it is set now: a new URL, a new secret or a removal made through one reaches the others before their next send, and within a minute for whether they queue anything.

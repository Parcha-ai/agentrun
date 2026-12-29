---
packages: @parcha/agentrun-computer
kind: fix
---
A phone's replies have a size limit, and its adb endpoint has to be at a public address. The phone harness provider reads at most 1 MiB of an answer to an adb request, then closes the connection and fails the call in words. Every answer it reads itself is a few lines, so a phone in use is answered as before; a program's own stream keeps the 1 MiB line limit it had. `connect()` looks the endpoint's host up itself, refuses it unless every address found is public, and hands adb the address it checked. A transport of your own may do the same with the new optional `resolve(host)`; one without it is given the host as before.

---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL (a Codex or pi pane): a person's stop or cancel closes the TUIs attached to the pane with a WebSocket close frame (1000, "the run ended") as the session stops, before the run's end is written; a session that stops while its run goes on (its runner stopping) says 1001, "the session stopped". Before, each client's connection was dropped with no frame (1006). On a hosted server, whose TLS edge passed the drop on late, a client attached through it saw the end 8 to 10 s after the run read cancelled; a frame is data to every hop and reaches the client as it is sent. A client that does not answer the frame within 1 s is dropped as before.

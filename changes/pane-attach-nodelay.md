---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
EXPERIMENTAL (a pane): an attach's sockets send at once. The CLI's socket to the server's attach route (`agentrun codex`, `agentrun pi`) and both of the server's sockets on that route (the person's, and the one to the runner's session) now have Nagle's algorithm off. Before, a small write that came while an earlier one waited for its ACK was held back, so fast typing and a stream of small terminal frames could lag by up to a round trip, plus the far end's delayed ACK.

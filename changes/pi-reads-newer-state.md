---
packages: @parcha/agentrun-serve
kind: fix
---
A server on pi 1.8.0 now opens and continues conversations that pi 1.11.0 stored, including ones cut off in the middle of an answer, a tool call or a wait before a retry. Before, pi 1.8.0 refused every conversation a later pi had touched (`Document 2 (pi.live) has newer version 4 than 3`), so an upgrade of pi could not be undone. It still stores its own format. This is a patch of pi-durable that this repository's install and the images built from it carry; an install of the published package resolves pi's own copy without it.

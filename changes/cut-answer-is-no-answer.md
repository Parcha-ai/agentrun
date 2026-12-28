---
packages: @parcha/agentrun-serve
kind: fix
---
A `pi.assistant` row whose message ended with stop reason `aborted`, `error` or `deferred` no longer counts as an answer to a computer-replaced note, matching the stop reasons `pi-durable` leaves out of its next request. When a turn after a computer-replaced note is cut or fails before answering and another new computer follows, the note still stands in the conversation and is not repeated.

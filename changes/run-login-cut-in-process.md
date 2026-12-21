---
packages: @parcha/agentrun-serve
kind: fix
---
A run on a model login its host supplies now cuts that login from everything its own process hands its runner: the run's record, its held state, its log lines, its trace, the questions it puts to a tool check or a result check, and the words of its end or of an error. The login is shown as "[redacted]" whether it is whole, in base64 or hex, in a tool call's arguments or result, in pieces of one streamed message, or split over two messages. A write of a run that carries no such value is sent as it is.

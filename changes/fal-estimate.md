---
packages: @parcha/agentrun-serve
kind: feature
---
A fal job the server can't price from its input is now held at an estimate instead of being refused.

Before, a job of a model whose units no input sets (a lip-sync billed by an output length its input does not name, a model billed per video or per compute second, a Kling job with shots) was refused unsent. Now it is held and booked at fal's own unit price for the model times ten seconds of a unit of time (seconds, minutes, hours, compute seconds) or one of any other unit. The job's words, on its usage line and in `POST /v2/fal/quote`'s answer, start with `estimated:` and say why its units could not be worked out. An estimated job is booked at its hold, whatever units its output states; on the model gateway it is booked, as every job is, at what the gateway says it charged.

A price of $0 and a model fal bills by its tokens are still refused. A job the server can price is priced from its input exactly as before.

Set `AGENT_FAL_ESTIMATE=off` on the server to refuse those jobs again. The setting reaches the run's own process, where its `fal` tool holds each job, and `POST /v2/fal/quote` reads it too. With estimates on, the `fal` tool on the model gateway also takes any model fal's catalog has, not only one whose price the server can work out from its input, unless the agent holds it to its own models (`fal.only_listed`).

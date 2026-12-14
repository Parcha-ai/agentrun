---
packages: @parcha/agentrun-serve
kind: fix
---
A Claude Code or pi pane on an OpenRouter model through the translated Messages route now has a request the person stopped booked at what OpenRouter's generation record says it cost, as a route that passes OpenRouter's stream on already does, instead of at its bound. The route passes the provider's id for the answer in one `ping` event, which Messages clients skip; `message_start` keeps the route's own `msg_` id.

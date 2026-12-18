---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
Phone session recovery preserves the release when a delayed provider listing or ready response arrives after another process released the phone.
A phone rented after its pending request expires is cleaned up if no claim recorded it and the vendor still reports it as live.

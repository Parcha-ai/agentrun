---
packages: @parcha/agentrun-serve
kind: fix
---

A run stopped while it waited at its cap, and then sent a message, no longer shows the earlier pause's budget card. It
reads at work until the new turn pauses anew or ends. Before this, it read as waiting for a raise, or stayed parked with
the earlier card after the turn was refused at the cap again.

A raise sent after that message and before the run pauses again answers `resumed: false` with no `message_id`: no pause
stands, the message is the turn, and the raised cap holds for it.

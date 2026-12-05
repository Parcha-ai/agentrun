---
packages: @parcha/agentrun-computer
kind: fix
---
boxd: a create whose SDK call threw not found after boxd had made the machine now finds that machine by its name and goes on. The SDK sets the delete timer itself, by the new machine's id, when boxd's answer doesn't show it applied, and boxd can read a just-made machine as not found for a moment. That create used to fail as not found, which the adapter reads as a create that made nothing, so the machine was left running with no delete timer. Now the provider lists the machine by the request's labels until the create's bound, waits for it to be ready, sets its delete timer at the backstop, then closes egress and hibernation as before. A machine still unlisted at the bound fails the create as a timeout, so the adapter's sweep by name settles it. A create from a snapshot boxd no longer has still fails as not found and evicts the baked image.

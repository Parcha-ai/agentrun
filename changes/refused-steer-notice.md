---
packages: @parcha/agentrun-serve
kind: feature
---
A run's view gains `refused_messages`: one entry for each message sent as a `steer` that the run's end refused instead of taking, with the `message_id` that `POST /runs/{id}/messages` answered, the `reason` the end gave, and `refused_at`. A host that sent a steer can now tell, from the run alone, that the steer never reached the agent and offer to send it again as a follow-up. A message that opened its ended run again was taken, so it never appears here. Steers written before this change carry no message id and are left out.

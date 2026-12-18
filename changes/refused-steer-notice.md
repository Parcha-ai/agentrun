---
packages: @parcha/agentrun-serve
kind: feature
---
A run's read (`GET /runs/{id}`) gains `refused_messages`: one entry for each message the run refused after its 202 said it was written, with the `message_id` that 202 answered, the `reason` (cut of secrets as the run's other words are, fixed words for a withheld run), and `refused_at`. It lists a steer the run's end refused instead of taking (`expect_mode` `steer` or `answer`), a steer its runner could not place, and a message that declined a pending approval, or a steer, refused by a cancel that won the run. A host that sent one can now tell, from the run alone, that it never reached the agent and offer to send it again. A message that opened its ended run again was taken, so it never appears here. Messages written before this change carry no id and are left out; lists and other answers don't carry the field.

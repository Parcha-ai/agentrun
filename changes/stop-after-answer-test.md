---
packages: repo
kind: ci
---
The test that a stop or a cancel sent after an answer to a waiting tool call wins, before a runner takes the run, is on again, as one test per case: an allow then a stop, a message that declines then a stop, and an allow then a cancel. Each writes both to the store while no runner is there, then starts one, and checks that the call never runs, the run does not resume, and the store keeps the answer.

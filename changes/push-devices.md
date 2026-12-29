---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A phone can be told when a run asks a question. Start the server with `AGENTRUN_PUSH_DEVICES=1`, and an app registers its Expo push token with `PUT /v2/push/devices/{device_id}` (`DELETE` removes it). Each new question sends each device one message through Expo's push service: that a run needs an answer, and the run's id, nothing else. Off by default; `capabilities.features.push_devices` says whether a server does it.

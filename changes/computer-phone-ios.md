---
packages: @parcha/agentrun-computer
kind: feature
---
The phone harness provider drives the account's cloud iPhone with `platform: "ios"` (and `deviceId` to pick one), as kind `ios` with the screen, input.touch and apps groups. It speaks the protocol over the session's control URL, which must be https on the API's own origin. It refuses `apps.terminate` in words, because the control API has no op that ends an app. The iPhone is parked: the descriptor lists it under `parked`, no configuration offers it, and serve refuses a phone setting that names `ios`. Conformance reads `COMPUTER_PHONE_HARNESS_DEVICE` beside `COMPUTER_PHONE_HARNESS_PLATFORM=ios`, and on an iPhone it sends no tap or text.

---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: feature
---
The `./kernel` entry now exports `createSessionController` and `SessionControllerOptions` for adapter packages. This API and its options may change while the other harnesses move onto it. Codex uses the controller with no change in existing behaviour.

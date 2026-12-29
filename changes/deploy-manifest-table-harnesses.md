---
packages: @parcha/agentrun-serve
kind: fix
---
Template package validation (`POST /v2/templates/import`, startup loading, `GET /v2/agents/{id}/package`, and `agentrun template validate`) now checks `agent.md`'s `harness` preference list and `model.choices[].harness` against the server's harness table (`tableIds`) rather than the static four-element `HARNESSES` list, matching agent definition validation. Packages naming `agy`, other owner-installed harnesses, or harnesses added by `--harness-module` or `--harness-recipe` now import, deploy, export, and validate cleanly, while unknown harness ids are refused with the server's harness ids in the message.

---
packages: @parcha/agentrun-serve
kind: ci
---
A test runs pi on a real runner under a native `web_search` setting, on two models. The model with a hosted search is offered the tool, and its search reaches its provider. The model with none runs without the tool, its launch says why, and no search is sent. No behaviour changes.

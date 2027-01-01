---
packages: @parcha/agentrun-serve
kind: fix
---
A connected agent keeps answering when a draft depends on an action its shadow cannot verify or a source it cannot read. A revision checks the original draft and the turns that held it before asking the model.

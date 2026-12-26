---
packages: @parcha/agentrun-serve
kind: fix
---
The runner's redactor reads secret shapes whatever it holds. Text that holds no shape comes back as it was, and a request to the model is unchanged.

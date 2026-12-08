---
packages: @parcha/agentrun-serve
kind: fix
---
Six bundled templates (`certificate-check`, `document-review-batch`, `gambling-jury`, `kyb-documents`, `merchant-risk`, `stream-router`) no longer name a key variable or a server's Settings in their `description`, which every console shows on the template's card, a hosted one's included. What a template needs is still its `secrets`, which apply checks and the plan lists by name, and a decision provider's key is still the server's own check when a run starts. A test holds every template's description to that.

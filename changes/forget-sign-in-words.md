---
packages: @parcha/agentrun-serve
kind: fix
---
The words on forgetting a saved browser sign-in say what the server does. The console's message for `409 sign_in_held`, and the title of a held sign-in's Forget button, say to try again shortly after the run ends or pauses, since the browser's vendor may still be saving the sign-in then. The README and the API reference say that the pointer leaves the agent's sign-ins before the vendor's object is deleted. The README also says that every forgotten pointer is kept until the agent is purged or deleted, and what `DELETE /v2/agents/{id}` does with an agent's sign-ins.

---
packages: @parcha/agentrun-serve
kind: fix
---
An agent edit sent without a `definition` wrapper, and refused for a missing or stale version, now also reports a problem with its name in the same reply. An invalid name gets the stored name as its example. A rename is reported as a field to remove. Before, the name was refused only by the next request, after you had sent the suggested version. Edits sent with a `definition` wrapper reply as before.

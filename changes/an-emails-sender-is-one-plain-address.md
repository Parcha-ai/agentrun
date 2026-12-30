---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
An email's sender counts only where its From line names exactly one plain address: the address alone, or a display name and the address in angle brackets.
- For any other From, `from` is empty in the email trigger's payload and in what `email_search` and `email_read` answer, and `from_uncertain` holds what the line says, as text.
- No `accept` condition on `/from` or `/from_name` holds for such a message, `exists: false` included, and a run it starts reads no thread. A trigger that asks nothing of the sender takes it.

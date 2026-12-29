---
packages: @parcha/agentrun
kind: fix
---
A message the server can't take yet is kept, and sent once more after the wait it names. `agentrun claude` and `agentrun pi` show the server's words with how long that is, then send it once, under the same key; refused again, or with a wait past 10 minutes, the server's words are shown and it is not sent again. `agentrun codex` gives the message back to its box at once, with the server's words and when to send it again, since Codex takes no key while its send is unanswered. None of them says any longer that the server did not answer when it did.

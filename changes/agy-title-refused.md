---
packages: @parcha/agentrun-harness-acp
kind: fix
---
agy's title call is refused at its model proxy, so a run no longer pays for it. agy 1.5.14 asks for a session title on `gemini-3.1-flash-lite-preview`, whatever model the run has. The proxy used to send that call on to the run's model and book it. The call ran beside the turn and was cut when the run ended, so a run could end with its cost unknown. The proxy now answers it 403 like any other request outside its table. agy ends its turns as before, and it asks for the title at most twice more in the session. Its compaction already goes on the run's own model, with tools, as a turn (measured on the binary), so nothing else used the side route. A run's log now holds the proxy's `refused` lines for the title.

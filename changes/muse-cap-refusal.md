---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A Muse Code run paused at its spend cap goes on as soon as the cap is raised. Muse asked a refused request again for minutes, since the model proxy answered it with a 400, and the paused run waited for that before it took the raise. The proxy now answers a refused step with a 402, which ends Muse's turn at once. A Grok Build start that was stopped while its files were being checked no longer replaces the session record of the next start.

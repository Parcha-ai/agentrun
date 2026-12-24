---
packages: @parcha/agentrun-serve
kind: fix
---
**A run on a Claude login its host supplies (`model_access`) is handed no model key.** Before, the run's process held the server's Anthropic key (from the environment or saved in Settings), its OpenRouter key where it had no Anthropic key, and the key of a gateway saved in Settings, though the run sent none of them.
- Its tools' keys stay, and the runner still makes its page checks on the server's TypeSafe key, which the run is never handed.
- A run moved to a model key gets its key from the moved message's turn on, as before.
- A login token refused while the run was already asking for a new one (the old one near its end) no longer ends the turn when the host answers with that same token. The host is asked once more, with the refused token's `refused_fingerprint`. If it answers with the refused token again, the turn stops on `model_login_token_refused` and the run waits for a message, as after any refused token.

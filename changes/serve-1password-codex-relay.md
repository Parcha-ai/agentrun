---
packages: @parcha/agentrun-serve
kind: feature
---
A Codex pane's command asks for the 1Password keys granted to its agent as the other panes' do: `agentrun-secret exec --keys GH_TOKEN -- <command>`. Codex runs its commands through its own exec-server in the sandbox, whose stdio the runner relays. The relay (`onepassword/codex-secrets.ts`) finds the syntax in each command Codex starts there, and in a person's `!command` and a view's command, which the session's front runs. Each gets the keys it asks for in that one process's environment, or a refusal in one line naming the key, with nothing it asked run. The finding and granting is the tool bridge's, now shared as `secretExec` (`onepassword/secret-command.ts`).

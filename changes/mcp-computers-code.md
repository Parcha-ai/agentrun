---
packages: @parcha/agentrun-serve
kind: feature
---
The MCP endpoint has code mode over its computer tools: `computers_code {code, language}` runs a JavaScript (or Python) script whose `computers.<name>(args)` calls are the tools `computers_<name>`, each with the caller's token, and answers only its output, so one tool call can start a sandbox, fan four commands out with `Promise.all`, release it and return a summary. `computers_search {query}` answers that API as TypeScript declarations rendered from the tools' schemas and docs. A script runs on the codemode engine (in the jailed child under `AGENTRUN_SCRIPT_JAIL=required`) with no network, environment, keys or files, has 90% of the endpoint's answer time, and its answer names any computer it left held.
- `computers_providers` (and `computers_start`'s `computer_unavailable`) name the providers with no keys here as one `unconfigured` list instead of a skipped row each.
- The computer tools' listings are short; what they cut is their docs, answered by `computers_search`.
- `whoami` says the deployed `commit` (`AGENTRUN_COMMIT`, else `RENDER_GIT_COMMIT`) and `schema`, a hash of `tools/list`. A number argument that arrives as a string holding one is refused on that argument, nothing done, in words that say the client's tool list is older than the server's (naming that hash) and to reconnect.

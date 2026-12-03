---
packages: @parcha/agentrun-serve
kind: fix
---
The provider's words that Settings → API Keys shows for a refused or out-of-credit model key (`run_refusal.words` on `GET /v2/settings/tool-keys`) now pass the runner's redactor from a workflow's model node and from a run in its own process, as the API says. Before, a workflow's model node cut only the key it sent and its own headers, and a run in its own process had its words kept as that process sent them. So a provider error that quoted another secret the server keeps sealed, such as another saved key, was stored and shown.
- The runner now holds the server's sealed secrets when it claims a run for its own process, as it does for a run it runs itself. What that process tells its runner (its journal's staged records, its log lines) is cut by them too.
- Words that reach the 300-character limit lose their last word and any end that could begin a held secret (blanks aside), so a secret the limit splits is never kept in part.

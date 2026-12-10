---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun, repo
kind: feature
---
EXPERIMENTAL: `GET /v2/rollouts` lists the pane runs the caller can read, newest first, each with its pane's CLI (`harness`), state and times. `agent` narrows it to one agent's runs. `since` keeps the runs started since a given time plus any still going. `GET /v2/runs/{run_id}/rollouts` pages one pane run's pieces of its CLI's session files from a cursor (`after`), each with its `entry_id`, `path` and `text`. The text is cut by the run's secrets when read, as its timeline is, and a page holds at most `limit` pieces (1 to 500) and about 4 MiB of text. Both read existing keys only.

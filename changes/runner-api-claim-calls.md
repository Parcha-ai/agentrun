---
packages: @parcha/agentrun-serve
kind: feature
---
The runner API serves a claim's store calls, its journal and a watch on its commands, so a runner in remote mode does a run's work through the server. Like the rest of the API, it is off unless `AGENTRUN_RUNNER_API=on`.
- `POST /v2/runner/claims/{run}/store/{call}` makes one store call under the claim's token. The server checks it against the same claim scope that a run's own process is held to over its channel: the claim's run, its claim, its agent, or an agent query. That table now lives in `runner-api/claim-scope.ts`, read by both. A call aimed at another run, claim or agent, or one the table does not name, is refused with 403 and counted. The store's own refusal of an allowed call reaches the runner as that error (422).
- `journal:commit`, `journal:mintId`, `journal:read` and `journal:close` reach the claim's own journal. A commit carries the stages made since the last one, so they land in that commit's one transaction under the claim's epoch fence. A commit under a claim that lost the run is refused on its epoch (409, `Fenced` on the runner).
- `POST /v2/runner/claims:watch` is a long poll over a runner's claims. It answers as soon as a command row of one of them is written, and the runner then reads it.
- A runner in remote mode retries a call whose connection was never made until the claim's own lease runs out, so a server redeploy inside the lease (a handoff of the store's owner lock) costs a run nothing. A write whose answer was lost is reported as unanswered and never sent again. Runners on the store and runners in remote mode can share one store: a claim one of them takes fences the other's.

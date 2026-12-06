# Recorded fixtures

Responses of AgentRun Server's `agentrun.v2/0`, recorded from a seeded server on its scripted model (synthetic content,
no key, no network). The recorder is gone; the files are edited by hand. Each file is `{request, status, headers, body}` as the
server answered.

They are kept in step with the contract by editing, not by recording again: when the served document makes a field
required, it is added to every fixture that answers that shape, with the value today's server sends on the faux model.
That is how a run's `place` (`{"mode": "runner"}`) and capabilities' `places` (with `default_place`) and `learning` came
in on 2026-11-11; `default_place` is null since 2026-11-25, as such a server (no box, and no shell on its runner) sends it,
with `default_reason` (lib/place.test.ts reads it). A run's `learning_work` came in on 2026-11-26 as `{"state": "none"}` with no runs, deadline or end: no run here started learning work. No other test checks the fixtures against the document, so an edit to the contract that changes a shape
these files hold edits them in the same change. Keep the rest as recorded.

Names: `run.<status>.<state>.<n>` is a run in that status and state, with `.timeline` and `.files` for the same run.
`run.with-files.*` is a run with an output file and that file's bytes. `error.*` are the server's typed errors.

Two recordings on 2026-10-28 from the same seed: one right after a restart (`run.working.idle.1`, `run.queued.working.1`:
runs not yet relaunched) and one 15 seconds later (`run.working.working.*`: the same runs relaunched, a live turn).

`capabilities.json`'s `tools` and `harnesses` are later recordings than the rest of that file (2026-11-03, a server on
the faux model with no keys): the console reads a tool only as the object serve sends, and a harness's default model only
from its `default_model`, and the first recording had bare tool names and no `default_model`. Since 2026-12-04 its
`workflows.node_tools` is web_fetch and web_search, and `tools[].nodes` is false for read, write, edit and browser, as
today's server sends them: a workflow's model node takes only the tools the runner binds for it, and `node_tools` is
the tools whose `nodes` is true (lib/agentForm.test.ts holds the two equal).

`timeline.legacy.completed` is one pi run's timeline (`GET /v2/runs/{id}/timeline`), recorded by its timeline projector:
a call row then its result row, the run settled. The run reads a missing file, reads three, searches and fetches the web, fails
a write outside its workspace, writes, asks a question, has a write interrupted and retried, and answers.

`error.definition-stale-etag` is a definition PUT with an `If-Match` that is not the current revision (412).

`write.*` are the agent writes, recorded the same way on a scratch copy of the seed: create (201), an edit with the
current `If-Match` (200, new ETag) and one with a stale one (412), an invalid harness (422 with its `fields`), and a run
on a harness the server does not run (409 `agent_not_runnable`).

`start.*` are run starts, recorded the same way:
- an agentic run (202, `Location`);
- the same request again with the same `Idempotency-Key` (the same run);
- that key with another body (409 `idempotency_mismatch`);
- a workflow run with its typed input;
- a workflow input its schema refuses (422);
- a sandbox agent's run on a box the server does not have (409 `agent_not_runnable` with `details.box`), recorded from a
  server started on the faux model with no box enabled.

`auth.*` are the owner's sign-in routes, recorded on a fresh server with accounts (the CLI's default) as the page meets them (same origin, the session cookie):
- no password yet;
- a password too short (422);
- setting it (201);
- signed in, and a read signed in (200) and without the session (401);
- setting it again (403);
- a wrong password (401), then the right one.

`run.escalated.*` are one workflow run that escalated, recorded from a server with live decision models during a QA pass rather than from the dev kit: a judge found the evidence did not support the claim, and the run completed with `review` (`needs_evidence`, its node and its reason). They are its run (`GET /v2/runs/{id}`) and its graph (`GET /v2/runs/{id}/graph`), the bodies as the server answered.

`run.deciding.*` are one workflow run with a decision in flight, recorded on 2026-12-04 from a server on the dev kit's faux
decision provider holding the second of two map items' decision (as `packages/serve/test/in-flight-decision.test.mjs` holds
it): its run, its timeline page (whose `in_flight` names the decision `decision`, at its `execution_path`) and its graph,
read while the decision was held. The runner's id in the run's `claim` and its `console_url` are placeholders.

No password is recorded: a request that sent one lists only its field names (`body_fields`), and the session value is a placeholder.

`learning.*` are one agent's learning, first recorded from a faux server with learning on. `learning.stats` is a refund-policy
finder's stats. `learning.off-*` are an agent with nothing learned and learning off: its learning, its runs, the
definition saved with learning on, the agent read again after it (`learning.off-agent-after`, as its page reads it), and
its learning after. `learning.diff-run` and `learning.diff` are a pair: Brooklinen's run, and what its learning changed
(`GET /v2/runs/{id}/learning/diff`: a line added to corrections.md and a workflow draft it compiled), for the run page's
"What it changed". When notes were deleted (corrections.md and workflow drafts are all an agent learns), the learning
views were edited to the served shape (`corrections`, `workflows`) and the diff pair to a corrections and workflow
change; the note-story recordings went with the notes.
No token is written to any fixture.

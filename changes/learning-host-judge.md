---
packages: @parcha/agentrun-serve
kind: breaking
---
On an API-only server (`AGENTRUN_API_ONLY=1`), the launch hook's host now judges what an agent learns before it is kept: each correction (`corrections.md` as it would be saved, with the run's new line) and each compiled workflow draft that passed every other check is POSTed to `AGENTRUN_LAUNCH_HOOK_URL`, signed as a firing is, with `kind` `learning_correction` or `learning_workflow` in the body. The host answers 2xx `{"verdict": "keep"}` or `{"verdict": "refuse", "category": "..."}`. Any other answer, none within 10 s, or no hook keeps nothing of what was asked: a refused correction is left out of its run's merge while a draft beside it still lands, and a refused draft is never committed and is not sent back to the model. The run itself is never affected. Who breaks: an API-only server whose agents learn now keeps nothing they learn until its host answers the two kinds (and one with no hook keeps nothing). A server that is not API-only, and a runner of an older server, are unchanged.
- The secret stays the server's: a runner beside the server asks the server's judge in its process, and a runner apart writes the ask to the store (`learning_ask:<event_id>` settings rows), which the server's relay sends and answers.
- The server writes `learning_judge` (`{ judged, relay }`) to its settings at its start, which runners read at each learning end.
- New problem rules on a run's learning: `host_refused` and `host_unjudged`.

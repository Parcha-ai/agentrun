---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, repo
kind: feature
---
A run whose final answer the model's own output limit cut now ends `completed` on that answer. Before, it ended `failed` (`run_failed`, `details.reason` `output_limit`). Its read serves the answer as the model wrote it in `result.final_answer`, and says it was cut in a new optional `result.cut`: `{ reason: "output_limit", output_tokens, message }` (openapi `cutanswer/1`; `reason` is a closed set, `output_limit` alone; absent, never null, on any other run), for example "The answer was cut at the model's output limit (32000 tokens)." The console shows that line under the answer.
- It holds on every harness whose answer can be cut: pi, Codex, Claude Agents once the CLI's own recovery of the cut is spent, and the ACP and OpenCode harnesses. The cut request is booked once, as any request is.
- An answer cut at the output the run's cap left it still fails in the cap's words, naming the cap that lets it finish. A provider's other stop (a content filter) and any error still fail the run.
- With an `output_schema`, a cut answer is not asked again. A json block finished before the cut is the run's `output`; one the cut broke reads `completed` with `output_error` beside `result.cut`.
- The run's timeline shows the cut text as its answer row, which audits and learning read. A grade's feedback round keeps the cut.

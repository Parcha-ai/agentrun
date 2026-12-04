---
packages: @parcha/agentrun-web
kind: breaking
---
The classifier's settings move into one `WebConfig.judge` (`JudgeConfig`), and a fetch asks for a part or for what an objective finds (`FetchAsk`), never both. The types now refuse combinations that did nothing, and `createWeb` and `web.fetch` throw on the old fields, naming where each went. AgentRun's server answers, logs and books exactly as before. What a caller changes:
- `createWeb({ decider })` becomes `createWeb({ judge: { decider } })`. The decider still ranks a search's results and labels each with its `relevance` by default.
- `createWeb({ decider, policy: "rerank+label" })` becomes `createWeb({ judge: { decider } })`.
- `createWeb({ decider, policy: "drop" })` becomes `createWeb({ judge: { decider, drop: true } })`.
- `createWeb({ decider, policy: "label" })` has no replacement: the label policy is removed. Use `judge: { decider }`, which labels and also ranks.
- `createWeb({ decider, pageGuard: true })` becomes `createWeb({ judge: { decider, pageGuard: true } })`. A page guard without a decider can no longer be written.
- `createWeb({ decider: { ...jev.decider, setup: JEV_SETUPS[name] } })` becomes `createWeb({ judge: { decider, rank: { trim: { keepWhole, chars, pick } }, find: { chunks } } })`. A trim can be given only under ranking (not beside `drop: true`), and it needs all three fields. `JEV_SETUPS`, `DEFAULT_JEV_SETUP`, `JevSetup`, `SearchSetup` and `FetchSetup` are removed. `Trim` is the new type.
- `jevWebDecider(jev, name)` becomes `jevWebDecider(jev)`. It returns `{ decider, model }`, with no `policy`, and the decider has no `setup`.
- `web.fetch(url, { offset, maxChars })` becomes `web.fetch(url, { part: { offset, maxChars } })`.
- `web.fetch(url, { objective })` and `web.fetch(url, { lookingFor })` become `web.fetch(url, { find: objective })`. To have a part answered when nothing can be found (no decider, or one that fails), add `fallback: { offset, maxChars }`. A blank `find` reads the `fallback` part.
- `web.fetch(url, { task })` is removed. A fetch that asks for a part is never judged: its record is `skipped: "no task"`. To judge a page, use `{ find: objective }`.
- `judgePart` and `LEFT_OUT` are removed: a fetched part is no longer judged in passages with some left out. Use `{ find: objective }`, which returns the chunks most likely to hold the objective.
- `siftSearch(decider, answer, { policy })` becomes `siftSearch(decider, answer, { rank: { trim? } })`, or `{ drop: true }` to drop. `DecidePolicy` is replaced by `Ranking`.
- New types: `JudgeConfig`, `FetchAsk`, `Ranking`, `Trim`, and `FailedRecord` (the record of a step that failed: a `DecisionRecord` whose `error` is always set).

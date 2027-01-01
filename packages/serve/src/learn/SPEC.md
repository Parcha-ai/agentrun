# An agent's learning: the contract

An agent's learning is kept by its host, as versioned rows in its store: its owner's standing corrections, one file, and the workflows its
runs compiled. Every run reads the corrections whole in its instructions, under `# Learned`, and its learned workflows
as tools. This page is the contract: the rows, the corrections, the workflow draft a compile turn gives, the checks,
the caps and the save. The code is the server's own, beside this page: `corrections.ts` (the corrections file),
`check.ts` (the checks), `workflow-draft.ts` (a draft's files and dry run), `compile.ts` (the compile turn's prompt and
the parser of its answer), `promote.ts` (the promotion record), `rows.ts` (the reads and the save) and `commit.ts` (the writes). None of
it calls a model: the rest of the server does.

The risk it is built against: an agent reads untrusted pages, and what it learns reaches every later run without a
person. So nothing a run worked out is served as words: a correction is its owner's own words, and a run's own
learning is a workflow, checked in code and then replayed against the agent's own answers before it serves.

## The rows

The agent's learning reads as a folder, paths and all, but is kept as rows in the store (SQLite or Postgres:
`store/sqlite/learning-rows.ts`, the tables `learning_saves`, `learning_items` and `learning_records`):

```
corrections.md                    the owner's standing corrections, one per line (one note item a line), served whole
                                  under # Learned
workflows/find-policies/          a workflow draft (one workflow item): its workflow.json and its README.md, together
```

Each save is one version of the agent's learning, with a random id (a run's seed, the log's `commit`), its kind (`init`,
`run`, `person`, `purged`), who made it and why. An item is never updated: each save writes the items it changed as
new versions, and the item at a version is its newest row at or before it. The promotion records, grades and audit
ledger are records beside them (`learning_records`). The host is the only writer: no run writes them, and nothing in
them runs.

They are the agent's, never its harness's: a definition that moves the agent to another harness (claude-agent, codex,
pi; a new revision, `PUT /agents/{id}/definition`) keeps its corrections, its workflows and their records, and every
run on any harness counts as one of the agent's own (compile_after, a check's inputs, the audits, the money rule). Its
next run reads the corrections under `# Learned` and is served by the promoted workflow as before
(`test/learn-harness-carry.test.mjs`).

## Corrections

`corrections.md` is a markdown list, one correction a line, in its owner's words (`correctionLine`: `- ` and the words,
whitespace folded to single spaces). A run is served the file whole under `# Learned`, after one line saying what it
is (`Your owner's standing corrections from earlier runs, one per line. Follow each one that applies.`). Nothing
picks, ranks or summarizes it: the cap keeps it short, oldest lines out first.

- An owner's feedback on a run (a grade's words, or a message they sent after the job's first) appends one line, at
  the run's end, in the same commit as anything the run compiled (`LearningChange.correction`). The run is a feedback
  round, `correction`. A compile the same round asks is told that line, on every attempt, after the corrections it
  already knows; a line the checks refuse is never told.
- A person replaces the file whole over v2 (`PUT /v2/agents/{id}/learning/corrections`, under the ETag its GET
  gave); an empty body empties it.
- `CORRECTIONS_CAP` is 8192 bytes. A run's correction that would take the file past it drops the file's oldest lines
  until it fits: the newest correction wins, and the run's learning says how many lines went (`dropped_lines`). A
  correction whose line alone is past the cap, or a person's whole text past it, is refused whole, never cut, and says
  why. So is one holding what must never be stored (below).

## A workflow draft

A workflow draft is `workflows/<name>/workflow.json` and `workflows/<name>/README.md`, both or neither; its name is 1
to 64 lowercase letters, digits, dashes and underscores, starting with a letter or digit. The host writes the README
from the one-line description the draft's block gives (`draftFiles`): front matter with the folder's `name` and that
`description`, and `status: pending` when a step calls a tool with no price (it waits for its owner's OK). A turn adds
or changes at most one draft. The workflow DSL's own `validateWorkflow` judges the draft, with no code run
(`executeCode: false`) and the agent's tools as the list a node may name: the tools its definition grants that a
workflow's call node runs on this server, so a harness's own tool (`Bash`, `exec_command`, `apply_patch`) is never on
it, nor is a tool the gate does not allow (set to ask or deny, under the server's tool settings and the agent's own): a
draft whose call node calls one, a composed workflow's inner node too, is refused in the words a workflow revision's
call node is, and the compile prompt offers only tools set to allow. A model node that names any tool is refused: a
learned workflow's model node runs without tools. So is a node the learned runner cannot run: a learned workflow runs
model and tool-call nodes, and decision nodes (a judge, pick or sift node, a route by question, a verify, an ask) on a
run that has decision providers. A decision node's provider (the one it names, else the run's default) must be one the
run has a key for and answer what the node asks, and the run's gate holds it under the provider's bare id (`jev`,
`parallel`, `openrouter`: a settings key that is allow by default, allow or deny): set to deny, the draft is refused in
the gate's words. Each decision is admitted on the run's one cap before it is sent and booked at what it charged
(`learned-workflow.ts`); one the cap has no room for is never sent, and the run pauses on the refusal. So is an agent
node that asks more than the learned runner's 8 turns, or `context: "fork"` (each node starts a fresh session). With no
list, a draft that names any tool is refused. A draft holds no node that runs code: no `code` node, and no call
`via: "shell"` or `via: "executor"`.

A draft the static checks pass is then dry-run (`draftDryRun`, the DSL's `dryRunWorkflow`); one they refuse never is.
It runs on its block's `example:` line, one JSON object, the run's own input to it, else on an input synthesized from
its input schema. Every model, Jev and tool-call answer is synthesized from the node's output schema: no request is
sent, nothing is paid and no tool runs. No code runs in the host: the dry run hands every code node to a runner that
refuses it, so the DSL never evaluates a code expression or body. Nothing large is built in the host either: a schema
whose minItems is past 100 or minLength past 1,000, or whose synthesized instance would hold more than 2,000 values or
64,000 characters, is refused (`workflow`), and a dry run handed one anyway stands down as not run before building it.
The bounds are read at schema positions only (properties, items, `$defs` and definitions, anyOf, oneOf, allOf and the
rest): a `const`, an `enum` value, a `default` or an example that holds `minItems` is data, never a bound. Its loops are
bounded the same way, read at node positions only (a chain's steps, a parallel's branches, a map's or a loop's body, a
route's branches, a composed workflow's root), so a literal shaped like a loop is no loop: a loop's maxIters past 50, or
nested loops whose maxIters multiply past 1,000, is refused, since a loop whose body asks no model (an empty map) is
work no step counts; and the dry run stops by the clock after 10 s. It checks the wiring of the path that one input
takes at run time (the state each step reads, the output's path and schema), not every branch or body, and never the
answers. The example is never written anywhere in the folder (the README holds `name` and `description` alone), and is
read for what must never be stored as every text the turn gives is: one holding a held secret or a secret's shape
refuses the whole answer.

## Compile once

What starts learning: a run of an agentic revision whose definition says `learning` (true or an object), or a run whose
start asks for it with `learning: {settings}` (RunCreate; its own model key and cap required), on a server whose
learning is on. Such a run's loop numbers are its start's settings when it gave them, else its definition's
(learning-setting.ts runLearningOf). A run's cap bounds its agent's work, never its learning: every piece of its learning
work (its compile turn, its check's replays on its own key, its audit's shadow) runs whatever the job left of the cap,
inside learning's runaway bound for the run, the cap and max($2, 2x the cap) past it (learning-work.ts
learningCeilingOf), on the run's own model key. What learning spends past the cap is split out on the run read
(`cost.learning_spend.absorbed_usd`), never billed to the run's owner; a piece that bound stops is a visible outcome,
`learning_bound`, on the run's learning, its `learning_work` or its audit row. Asked on a server
whose learning is off, the start is refused (`400 learning_off`). The agent's own reads (its pending count, the loop and
promotions reads, an owner's replay, an audit's hold) take the newer of its newest asking run's settings (by its start)
and its current revision's definition (by its save): a revision saved later wins, one with no learning reading as not
learning, until another run asks (agent-run-learning.ts learningOfAgentNow). Every asking run is named in a settings key
of its own (`agent.run_learning.<agent>.<run>`, its start's time) before it is made; a failed write refuses the start
with nothing made. A start writes its own key and reads no other, so starts never contend, however many asking runs the
agent has or starts at once. Reads list the agent's keys and take the newest named run that exists, so a start that
makes no run removes only its own key and never hides an older one, whatever the order of overlapping starts. Every
asking run that is there stays named, older ones included: a run's purge removes its key (agent-delete.ts purgeRun),
and the newest left reads again; an agent's purge removes its keys alone (a dotted id's, `a.b` of `a`, are left). A
follow-up to an asking run brings
its own `model_key` or is refused `400 learning_needs_cap` inside the write (routes/run-launch-secrets.ts messageSeal), and a grade opens no
feedback round on it (runner/feedback-round.ts). The object on a trigger's start or a workflow revision's start is
`422` at `learning`, before anything is stored.

The compile turn is one more turn of a run's session at its end. It asks for the first workflow, a first draft, once the
agent has its definition's (or the run's own settings') `learning.draft_after` completed runs of its own (a run its
learned workflow answered alone and a check's replay run are not counted, except a run an unchecked draft answered alone
when the agent called it: `learn/compile.ts` agentRun), and for a revision of one only when its promotion record holds
it, once per hold. `learning.serve_after` (20 by default) is when the draft's check starts (below); `compile_after` is
its old name, read as it when `serve_after` is left out. `draft_after` is opt-in: left out, it is `serve_after`, and
the loop is as it was before it: the draft compiles at serve_after, its check starts on the next claim, and no agent is
offered it. A definition with `draft_after` past its `serve_after`, or with both `serve_after` and `compile_after`, is
refused (`learning-setting.ts` learningSettingIssue).

Before asking for a first draft, revision or restart, the runner applies the promotion check's `checkedStart` rule
to the run's definition and launch. It reads the check's inputs before schema matching, including the ending run.
When an action is required, a successful recorded call must be among the draft's allowed call tools and outside the
check's exclusions. One run in the window suffices if it meets that requirement and every successful call in it,
including reads but excluding `llm`, is among the draft's allowed call tools.
A call node cannot ask a person. If a required match is impossible or a recording cannot be read,
the run reports `not_due` with `no_action`. This spends no attempt and leaves any held or serving revision in place.
The next due run checks its own window afresh. SDK checks use future native turns and keep their own rule.

With `draft_after` under `serve_after` (`learning-setting.ts` draftsEarly), the compile turn is told its draft is
offered to the agent as a tool until its check passes (`learn/compile.ts` DRAFT_LINE), never that it runs first, and
until its check promotes it, the draft is an unchecked draft the agent may call: from the agent's next run its
`learned_workflow` tool offers it (`runner/promotion.ts` toolFlowsFor, draftOffered), its line in the tool's description
marked `(unchecked draft)` and one more line telling the model to check its output against the job before it uses it,
and to do the job itself where it is wrong (`learned-workflow.ts` DRAFT_WORDS). Nothing runs it first. It is offered
while no revision of its workflow is promoted and serving (a champion's text stands in for it then, as before), its
digest has no record yet or its check is replaying, and no correction merged after the save that wrote it (a draft never
follows a correction it was not compiled with; `holdCorrected` does the same for a promoted revision). A held draft
(a check's hold, a stop) is not offered; the money rule leaves one out as it leaves out any revision the agent calls
(`workflow-first.ts` toolStopsOf over the agent's `workflow_calls`, each charged to the revision it ran). On a server
with a launch hook, the draft is put to the host twice before the model sees it, as any learned workflow is: at its
commit (`learning_workflow`) and at each claim that would offer it (`learning_served`, the item carrying `draft: true`).
A connected (SDK) agent's start is not offered drafts. A hand-back, a stop by the money rule and a wrong grade of a served run ask for none: each is one
sample, and the hold reads it among the workflow's others. The turn reads the agent's last runs (each run's input, tool
calls, answer and what the person said after it), the workflow language as the DSL renders it (`authorContract`, with
this host's addendum) and one worked example the checks pass. An SDK task carries no owner feedback, so its runs learn
through the compile turn alone.

Its answer is one ` ````workflow <name> ` block (four backticks, so a code block inside it stays in it): front matter
with its `description:` and `example:`, then the JSON. The host reads nothing else: no file the run wrote, in its copy
of the folder or anywhere, is ever read. The draft's files go to the checks as changes against the save the run
started from (a revision's against the save its text was read at). What they refuse goes back to the model, as data,
and the turn answers again, up to `COMPILE_RETRIES` (3) times. A draft that passes is saved directly
(`commitDirect`): nothing grades it, and its promotion check (below) decides whether it serves.

A job compiles once: a turn whose drafts all fail their checks is the compile's attempt all the same, kept as a
promotion record (a hold with nothing checked, `n` 0, its reason starting "its draft failed its checks" and naming
them). A first compile's earns the one recompile, as a check's hold does; a recompile's stops (`check.stopped`).

## Promote once

A new revision is checked once before it serves (`runner/promotion.ts` startCheck, settleCheck). The first run that
lays it (with `draft_after` under `serve_after`, the first once the agent has `serve_after` completed runs of its own,
its caller's, counted as the draft's are; before then the claim records and reserves nothing, and the agent may call the
draft; a run the draft answered alone when the agent called it is one of them) replays it on the inputs of the agent's
last `serve_after` completed runs it fits (one replay run each, at workflow cost, one check at a time), and the agent
takes the runs meanwhile. A run whose agent answered through that very revision (its `workflow_calls` name an agent call
of its digest that answered) holds the draft's own answer, which the draft would agree with: it is no input, unless a
grade judged it (the grade is the owner's known answer), and the check's words count how many were left out. A check
record's bar keeps the window as `check.compile_after`, the name it has always had. The check judges the draft field by field
(`learn/field-check.ts` check): each field of each input it answered alone against that field's best known answer, the
expected answer of the agent run's newest grade (`Grade.expected`), else the agent's own recorded answer to it; no teacher is read. Fields are split only where the definition names them (agree_on, the
owner's own names): there each path is judged against the grade's value at that path. With no agree_on there is one
field, the whole answer (`answer`), judged against the agent's answer with the grade's expected keys written over it
when both are JSON objects, else against the grade's expected answer whole (`learn/promote.ts` knownAnswerText: equal,
or the same decision by the grader's verdict on the draft and that answer, which the replay run asks; the grade says
whether the agent's own answer was right). The agent said `{"answer":42,"note":"checked"}` and the grade expects
`{"answer":41}`: a draft of `{"answer":41,"note":"checked"}` is right. A disagreement still shows the recompile the
grade's own expected answer. With no grade, it is judged against the agent's answer (equal, or the grader's same
decision). A run its owner corrected by message (no grade's expected answer, nor a grade that said right) keeps its recorded answer, never written over: the replay's grader is shown it with the owner's correction beside it (kept on the run's learning row as `correction`, and on the verdict as `replay.compared.corrected`), the correction winning where they differ; the agent's answer counts as wrong, and only a verdict asked with the correction counts: its same decision is right, equal answers or not (equal ones ask it too; with no verdict kept the input is unjudged: a message may be a question or thanks, not a correction), and a disagreement shows the owner's words as known `correction`; under agree_on it changes nothing. No field name is ever taken from a
grade's keys: they are a person's data, and a run's purge leaves them nowhere in the record. A grade with no expected answer still says something: not
correct, on the whole answer, makes a draft that repeats it wrong there, and leaves any other answer unjudged (under
agree_on it names no field, so it changes nothing); correct changes nothing (the agent's answer is known as with no
grade, at the same bar: a thumbs-up never makes the check stricter). A draft whose answer is the one a grade marked
wrong (sameAnswer: equal as JSON or trimmed text, in any dress) is never right on that input, whatever the grader says. A
grade that contradicts itself (marked wrong, yet its expected answer written over the agent's is the agent's answer)
gives that input no known answer: unjudged. Each replay's record keeps the grade it was judged with
(`replay.compared.graded`, null for none; with equal answers too, where no model is asked), and the check judges that
input on it: a grade given after the replay ended counts from the next check, never makes this one's pair stale. A
learning reset deletes the grades and keeps the replay runs: their records and journals keep the grade content they
were judged with, as their grader prompts already did. An unjudged input is never right: not on every field at once, and a field judged on fewer than `alone_min` of
the inputs that carried it fails. A field passes on all its known inputs pooled, wherever each one's known answer came
from: at least `agree_min` of them right. Its graded inputs keep their own bar too: at least `agree_min` of them right,
and within 0.02 of the agent's own accuracy there, one miss always allowed in each (misses at most
max(1, floor((1 - agree_min) n)); a correction, where the agent was wrong, is no free pass). So agent-known inputs never
carry graded ones the draft got wrong: 80 agent-known right and 20 graded wrong hold, while one graded input missed
among 19 the agent knows serves. `check.fields.<f>.by` keeps each source's counts. It serves when at least `alone_min` of the inputs were answered alone, at least
`agree_min` of those were right on every field at once (the joint floor: misses spread over several fields add up; its
verdict kept as `check.joint`, which a hold's words and the cost summary's `cleared` read), and every field passes; a hold names the failing fields (`check.fields`, each with its counts and reason), or its fields
together when only the joint floor fell short, and each disagreement the fields it had wrong, with the known answer of
each a grade gave (`expected`, its value cut and redacted, and its source), which the recompile is asked to
say. An unjudged input is listed too, its field marked with no value: `unknown`, the recompile told the owner marked
the agent's answer wrong without giving the right one, or `contradicts`, told the owner's grade contradicts itself
(marked it wrong, yet the right answer it gave is the agent's) and there is no known answer there. A purge blanks each value and keeps the field and source. The recompile prompt is not reached: it quotes each disagreement's input, the agent's answer and the grade's expected value, and it is asked in the agent's next user run, whose journal keeps it; purging the graded run leaves that copy, as it leaves the traces of other runs a compile prompt quotes. Phase 4d moves the compile turn into a learning run of its own, made from the runs it quotes, so a purge of any of them deletes it. The record counts
the agent's side too (`check.agent_agreed`: of the inputs answered alone, those the agent's own answers had right on
every field against the same known answers), which the cost summary's `agent_pct` and a replay's `agent_acc` read. No
agree_on path may hold a `__proto__` segment, on a write or a read, nor a grade's expected answer a `__proto__` key.
Against the agent, the answers are compared on the fields
that say the decision, as the definition declares them in `learning.agree_on` (`learning-setting.ts` agreeOnOf): dotted
paths into the answer's JSON object (`verdict.decision`, `["mcc", "riskTier"]`), each segment an object's own key; each
path must resolve in both answers' values (bare JSON, a whole fence, or the last fenced json block) to equal values, and
a path that resolves in neither or in only one (a key missing, a segment through an array, text or null) disagrees.
Without it, two answers equal as JSON or as trimmed text agree with no model call, and two that differ are read by the
grader (`learn/promote.ts` gradeAnswers, `runner/compare-end.ts`): the agent's fast model (its `model_tiers.fast`, else
AGENT_MODEL_FAST), else, with neither set, the agent's own model (`runner/adapter-run-spec.ts` graderRouteOf), asked once by the replay run itself at its end whether its answer and the known one (the agent's, or
for a graded run the known answer above) reach the same decision, its system text GRADER_PROMPT and its reply `{"same": boolean, "differs_on": string | null}`. Its request goes
through the run's own session on a tier proxy of its own (route `grader`), judged by the run's cap before it leaves and
booked as the run's spend, so it is the check's cost (`check_usd`); a cap refusal never parks the run. It is asked once
more on a transport failure alone. Its wait is raced, as the end-of-run turn's is, against the run's stop or cancel, a
lost claim, the session closing and a 60 s deadline (GRADER_DEADLINE_MS): each one aborts the request at once, and it is
asked no more; what it spent before is booked as any cut request is, and a stopped run keeps no verdict. A reply that is
not the verdict, a request that failed twice, one cut by its deadline, and a cap refusal differ, never agree by default,
in words ("the comparison could not be read: ...", "the cap held the comparison"). The verdict is a root journal entry
(`agentrun.learning.compared`) that the run's metrics keep (`replay.compared`), naming the two answers it read (`pair`,
a digest of both); the check reads it through checkInputOf (compareAnswers on a whole answer), the one comparison the
audit makes too (answerJudged). A verdict whose
pair is not the two answers read at the check (the agent's run answered again after its replay was compared: a
follow-up) is stale, and that input differs ("the comparison read an earlier answer: ..."), as one with no verdict
does: no claim asks the grader again. The record keeps `check.grader` (the
model) and each disagreement's `differs_on` (cut to CHECK_TEXT_MAX), its reason says "compared by the fast model
(<model>)", or "compared by the agent's own model (<model>; no fast model is set)", and a hold says "its answers reached a different decision from the agent's on k of n (for example:
<differs_on>)". When no grader's verdict was kept (no route to it could be made) the whole answer decides, and a hold that answered
some inputs alone and agreed on none says "its answers never matched the agent's word for word, and no model compared
their decisions (...); name the fields that carry the decision (learning.agree_on)". No field is read off the `output_schema`: its enum can be an echo of the owner's setting (kyb's
`risk_appetite`) while the decision sits deeper (`verdict.decision`), and a default that promotes on the wrong field is
worse than one that never promotes. A shipped template whose answer carries a decision declares it (kyb, inbound-lead),
each path a required property of its output schema at every level (`templates.ts` readPackage refuses one an answer may
leave out); one whose answer is generated text (market-monitor, release-notes) goes to the grader. The record keeps `check.agree_on` when it compared paths, and its reason says "said what the agent
said on mcc and riskTier": agree_on asks no model, free and exact where the definition can name the fields. Of the
inputs it ran on, `alone` is the share
it answered with no escalate and no failed step (a replay obeys an escalate, so an input one of them hands back is no
answer alone), and `agreed` counts those right on every field. A newer revision that comes while a
check runs waits and records nothing; the claim after the running check is decided starts the newest. It is promoted
when alone is at least `learning.alone_min` (0.7), `agreed` is at least `learning.agree_min` (0.8) of `alone`, and
every field passes (above). Otherwise
it is held, and the agent's next run it fits asks one revision with the inputs it did not agree on as data (each one's
input, the agent's answer, and the draft's answer or why it handed it back); that revision is checked the same way.
Held again, it stops (`check.stopped`): the agent keeps the runs and nothing compiles again until new evidence after the
stop restarts it (`runner/learning-end.ts` compileAskOf): a correction merged into `corrections.md` after it (a run's or a
person's save), or `serve_after` of the agent's own completed runs started after it, the ending one counted. A
restart is a first compile again: the stopped revision's revise (or, after a first compile's failed drafts, a new
compile) is attempt 1, and its one recompile attempt 2, which stops again (`reviseAttemptOf`, `newCompileAttempt`).
Evidence from before the newest stop restarts nothing, so each restart costs at most two compiles. A stop with nothing
checked and a recompile's failed draft restart the same way. A correction merged into `corrections.md` after a revision
was promoted (a run's or a person's save, after the promote record that began its digest's newest run of them) holds it
at the first claim of a run it would serve (`runner/promotion.ts` holdCorrected): a `hold` record of its digest, told
apart by its reason (`a correction merged after it was promoted`), no check on it. That run is the agent's, which reads
the correction under `# Learned`, and its end asks the hold's one revise under the run's own cap (a cap that can't cover
it asks none, and the hold stays for the next run); the revision is checked before it serves, as every revision is. A
correction merged before the promotion was there when it was checked, and holds nothing. The claim reads the
promotion again before it holds: a claim that read the revision promoted and then finds any newer record of its digest
(another claim's hold, say) serves nothing. A run launched before the correction reads the agent's seed again at its
first claim, before any turn (`runner/learning-reseed.ts`: a correction merged after the save its start names), so the
agent turn the hold sends it to, and the revise asked in that session, read the correction under `# Learned`; a replay
or a shadow keeps its start. The run whose merge kept the correction says when it applies (`correction_applies` on its
learning, and its `detail`): `now`, `after_revise` or `waits`, about the revision a claim of a run of its job would
serve, read as the claim's first choice reads it, a champion held since still named (`runner/learning-end.ts`
correctionAppliesOf, `runner/promotion.ts` servingChoiceOf), and about main's revision that takes the run's input, the
one a revise rewrites (revisedFor, which compileAskOf picks its revision with). `now` when the agent answers the job from
the next run and no revise comes: none serves it, or only a champion does in place of main's revision that does not take
the input (the next claim holds the champion, but no revise is ever asked of it). `after_revise` when main's revision is
the promoted one serving, or is held, at its first check or after a promotion, with its one revise not asked yet.
`waits` when that revise was asked, or main's revision is unchecked or still in its check (its promotion comes after the
correction and holds nothing). The record keeps `check`: the bar it was held to, `n`, `agreed`, `alone`, the runs it read, the tools that stopped
skipped inputs (`skipped_tools`), each field's verdict (`fields`) and, on a hold, the disagreements. A promotion by
check is never moved by its served runs' grades. The
inputs are the agent's last `serve_after` runs of its own picked first, however many runs its workflow served since.
Every reserved input counts in `n`: one whose replay run was never created, or never ended, by the check's deadline is a
failed input, never left out, in `n` and in `outcomes` alike (the record's `unstarted` counts the never created; every
one: its replay's read is `failed`). A draft with nothing to check it on (none of those runs has an input it takes, or every
input was skipped at a write, such as an MCP tool listed with no `readOnlyHint`) is never promoted: it stops
(`check.stopped`, `n` 0) with a reason starting "nothing to check it on", which the loop read shows as the compile's
draft error, and it asks no recompile (a revision would have nothing to be checked on either).

The shadow audit: a run a promoted revision serves first is audited at 1 in `learning.audit_every` (10), and at 1 in
`learning.audit_every_later` (20) once that revision has served `learning.audit_later_after` (50) runs. The draw is
sha256 of the run's id, so a claim taken again draws the same (`learn/audit.ts` auditDrawn). The served count it reads
pages past the shadows and the agent's own runs (`learn/compile.ts` lastRunsOf), never a fixed window of newest runs.
Only a run whose whole context is its input is drawn (`auditableLaunch`): one started over the API, or one a schedule or
a plain webhook started (its input holds the trigger's message, the payload and a schedule's previous result; the
shadow carries no trigger and no origin, so it is no run of the trigger and never answers through it). One any other
trigger started (GitHub's checkout, the email thread its tools read alone, a webhook conversation's later events) is never
audited, counted `not_auditable` on the promotions read. And only an agent every tool of which only reads, by the rule a
shadow's tools are read by (`auditWriterOf`: an MCP tool by its pinned `readOnlyHint`, a built-in by the audit's own
list AUDIT_READ_TOOLS, never the replay's READ_TOOLS: the file read, the web reads, pdf_pages, llm, email_search,
email_read and calendar_events; the computer's tools are writes): an agent that can call a write is never audited, and the promotions read says why
(`audits_off`, "audits off: <tool> can write"), since a shadow would do that write a second time. A drawn run, at its
end (`runner/audit.ts` withAudit, before the end commits, the workflow read from its journal), first appends a started
record to the audit ledger (`{source: "started", run, shadow_run, workflow, digest, promoted_at, turn, at}`, `turn` the id
of the run's newest answer row then: the answer audited), then starts its shadow run (startAudit). A capped run's shadow is capped at what the served run's learning bound left: its cap now and
learning's runaway bound past it (max($2, 2x the cap)), less what it spent (`runner/learning-end.ts` auditRoomOf; a
spend not known leaves the runaway bound alone), so the two never spend past that bound; what the shadow spends past the
served run's cap is absorbed, never billed (`cost.learning_spend`). The served run's later gates count the shadow beside
it (shadowBesideOf: its cost once it ended, its cap until then). With less than a run's smallest cap left of that bound
(`RUN_CAP_MIN_USD`, $0.01), no shadow is started: the row `{..., shadow_run: null, agreed: null, skipped:
"learning_bound"}` is written instead (a row written before reads `"no allowance"`). A shadow never
waits on a person: where it would park (an approval its tool settings ask, a raise of its cap, a question) it ends failed
at once in AUDIT_PARKED's words, the ask its park wrote withdrawn in that end's commit, its cost booked
(`AdapterRunSpec.neverWaits`, the adapter loop's parkClaim; the gate is not bypassed: nothing it asks about runs, and no
one is asked). A shadow ended once its cost passed its cap (the kernel's overCapEnd) is one too. Its row is
`parked: true` with `agreed` null: neither agreed nor disagreed, never counted toward the hold. The shadow is the same agent and revision on the
same input with learning off (no seed, no end-of-run turn), its id `audit.<run id>`, its launch's `audit`
naming the run it audits; a shadow whose line could not be written is never created. The shadow is no row of the run
list, sends no webhook, is no run of the stats, GET /runs/{id} reads it with `audit_of` and `path` `audit`, and its cost
is the served run's learning (its `cost.learning_usd` and its learning cost in the cost series; `cost.usd` stays the
served run's own spend). While the shadow is queued or running the served run's all-in is unknown, never $0
(`learn/ledger.ts` shadowCostOf): its `cost.learning_usd`, `cost.all_in_usd` and learning cost read null until
the shadow ends. Each claim of a run that learns first settles the open audits (started lines with no row yet), reading
each one's two runs by id, never a window of newest runs: once both ended it writes the row `{run, shadow_run, workflow,
digest, promoted_at, source: "shadow", agreed, served_cost, shadow_cost, turn, at}`, `agreed` by judging the served
run's answer row `turn` against the shadow's answer as its check judges a draft against the agent's
(`runner/promotion.ts` answerJudged: its revision's `learning.agree_on`; else the grader's verdict, which the shadow
asked at its own end on its own cap, so its request is the served run's learning cost, kept in its metrics as
`audit.compared`; else whole), read from the run by that id (null when either answer is missing or a run is gone, never
counted): a follow-up's answer since is never the one compared, for the verdict or a hold's disagreement. An owner's
grade of a run the workflow answered alone is a row too (`source: "grade"`, `turn` the answer graded): `agreed` the
grade's `correct`, the owner's verdict on the served answer itself, however an `expected` answer words it; but a
grade that marks it wrong under the revision's `agree_on`, with an `expected` answer, is judged on those fields alone,
each against the expected answer's value where it gives one, so a correction of what no `agree_on` field says is no
disagreement. The check and the audit read one ground
truth: a served run with a grade's row is counted by that row alone, never by its shadow's (the agent's answer again,
which the grade may have corrected). `promoted_at` names the promotion the line counts for: the `at` of the
promote record that began the digest's newest run of promote records (`learn/promote.ts` promotionStartOf) when the
shadow started or the grade was given. The host alone appends to the ledger, one record a line, each
claim's batch oldest served run first. GET .../learning/audits reads the rows. The hold is a function of
the ledger: every such claim applies the rule again over the rows as they are, rows added or not, so a hold a crash lost
after its rows were committed is made at the next claim. The hold rule (`applyHold`) reads the newest
`learning.hold_window` (10) rows with a verdict of the serving revision's current promotion (so a revision its owner's
replay promotes again after a hold starts on none): `learning.hold_disagree` (3) disagreements or more hold it (a hold
record carrying `audit`, keeping the bar, the rows read and each disagreement's served run, shadow run, input, the
agent's answer and the workflow's, and a grade's right answer (`expected`) where it gave one, each text cut of the host's
secrets whole before it is shortened to 1,200 characters, `redact/secrets.ts` excerptShown, as a check's are). The agent
takes the runs, and its next run it fits asks one recompile with those disagreements as data, asking for the known
answer (a grade's where one was given, else the agent's); S3a's check decides it on its usual inputs plus the
disagreeing shadows' ones. A second audit hold within `learning.stop_window` (100) served runs of the first stops it
instead (`audit.stopped`, reason "stopped: the workflow disagreed with the known answer twice"): no compile is asked. The graded hold is gone: a grade is one more row. The money rule
still stops a workflow that costs more than the agent by hand. It compares like with like: its served side is what
serving a run cost, the job and its look-back (`runner/workflow-first.ts` costLineOf, `learn/ledger.ts` RunFigures
`serving_usd`). A run's audit shadow and the replays of a check it started on its own model key are costs of
checking a workflow, never of serving the run, and the by-hand side carries neither: both stay on the run's bill, its
learning cost and the cost series, and the money rule leaves both out, so auditing or checking more (a hold window, a
smaller `learning.audit_every`) never stops a workflow that still saves. A served run whose shadow or check is queued
or running is read at its serving cost, not left out.

The answer's step-down (`learning.answer_step_down: true`, off by default; `learn/step-down.ts`). A compile writes the
answering step on the agent's model, and the first revision is checked and promoted that way. With the setting on, a
claim whose laid revision is the champion that serves its run writes that revision again with each answering step
(`learn/check.ts` answeringSteps) on the fast tier and nothing else changed (stepDownText), as the workflow's newest
revision: a save of the run that wrote the promoted text (its purge takes both), once per promoted revision ever (its
merge key, `answer-step-down:<name>@<digest>`). Only where the run may be served one (stepDownBar): the host sets a fast
model of its own (`AGENT_MODEL_FAST`) that is not the run's model, the agent can call no tool that writes
(`learn/audit.ts` auditWriterOf), and the run's audit can rebuild it (auditableLaunch); else nothing is written and the
claim says why (`answer_step_down: ...`). The next claim that lays it checks it as any revision: the same bar
(`agree_min`, `alone_min`, `agree_on`, a first attempt) on the agent's last `serve_after` runs of its own, never a run a
workflow answered, nor one the agent answered through any revision of the workflow unless its grade gives the known
answer. Every record of it carries `step_down: {from}`, a later record of its digest (an audit's, a correction's) keeping
it. While it is checked the revision it stepped down from serves. Promoted (only while that revision is still the
champion, read in the same write), it serves the runs that may be served one; any other run, and every run once the
setting is off, is served the revision it stepped down from. Each of its first 10 served runs is audited (its shadow
drawn at 1 in 1), and one disagreement on any of those runs holds it, however late its row lands; past them, the
agent's own `hold_window` and `hold_disagree`. Its owner can't replay it (`askReplay` refuses with 409): only a claim,
whose run says whether it may be stepped down, checks it. Held, by its check, its audits or a correction, the revision it stepped down from is the champion again
(`learn/promote.ts` championOf), never the agent; its hold asks no recompile and never stops (`learn/compile.ts`
heldNamesOf, stopsOf), and the claim that finds it held writes that revision's text back as the folder's (merge key
`answer-step-back:<name>@<digest>`). It is not tried again for that revision: new evidence is a new revision of the
workflow promoted (a correction's revise, an audit hold's recompile, a person's edit checked), which steps down once in
turn. The money rule is unchanged: each digest's served runs are its own, and the step-down's check is learning spend.

## The caps

Over a cap is refused, never cut, with one exception: a run's correction (a round's line, a feedback or a grade's
words) appended to `corrections.md` that would take the file past its cap drops the file's oldest lines to fit, so the
newest correction wins (`dropped_lines` on the run's learning). A correction whose line alone is past the cap, and a
person's whole-file edit past it, are refused, nothing dropped.

| What | Cap |
| --- | --- |
| `corrections.md` | 8192 bytes (a run's correction drops the oldest lines to fit) |
| A draft's `workflow.json` | 49152 bytes |
| A draft's `README.md` | 1024 bytes |
| Workflow drafts one turn adds or changes | 1 |

## The checks

`checkDraft` refuses, before anything is saved:

| Rule | Meaning |
| --- | --- |
| `outside` | a path that is not one of a draft's two files |
| `file_name` | a draft's folder whose name is not a workflow's |
| `file_mode` | a link, a folder or anything else that is not a regular file |
| `encoding` | not UTF-8, in a file or its name |
| `deleted` | a draft's file that was there, gone |
| `too_large` | a draft's JSON over 49152 bytes, its README over 1024, or `corrections.md` past 8192 (a person's whole-file edit, or one correction's line alone; an appended correction drops the oldest lines instead) |
| `invisible_unicode` | a character a reader does not see, by code point |
| `secret_shape` | text shaped like a secret, by kind, in a file or its name |
| `secret_value` | a value the host holds as secret, in a file or its name |
| `front_matter` | a README that sets more than `name` and `description` |
| `kept` | a workflow a person retired, or one waiting for its owner's OK: a run never changes it |
| `workflow` | a draft the workflow DSL refuses (a tool off the list among it), one not JSON, one whose dry run failed, one whose answering step (the model node writing the key `output.path` reads) names tier `fast`, one whose model step off the fast tier reads a page it fetched (compact state, below), one whose answer carries quotes of pages it fetched with no code quote check (below), or a README that does not name its folder or has no description (a draft is always both files: one answer gives them) |
| `no_tool_list` | a draft that names a tool, checked with no tool list |
| `executable_node` | a draft with a `code` node, or a call via shell or executor |
| `host_refused` | on an API-only server, a draft that passed every other check, or `corrections.md` with a run's new line, that the launch hook's host refused (`learning-judge.ts`) |
| `host_unjudged` | the same, where the host did not answer `keep` or `refuse` within 10 s, or the server has no launch hook: nothing unjudged is kept |

- A character a reader does not see: format and default-ignorable characters (zero-width, bidi controls, tag
  characters), private use, line and paragraph separators and control characters other than tab and newline. An
  emoji's joiners and variation selectors, and the joiners some scripts need between letters, are text.
- Text shaped like a secret: well-known key prefixes such as AWS, Google, GitHub, Slack and `sk-` keys, JSON web
  tokens, Standard Webhooks signing secrets (`whsec_`), URLs with a password, and PEM private-key headers. A value the
  host holds counts as written, as JSON writes it, percent or form encoded, in base64 or in hex. A draft's folder name
  is read as its file's name is. Before anything is kept, every name and text the turn gave is read whole for what must
  never be stored (`unstorable`), a file over its cap included; corrections are read the same way
  (`correctionsProblems`).
- Compact state. A model step off the fast tier (an agent, decide, extract or report step with no `"tier": "fast"`,
  the answering step among them) never reads a page a call step fetched: a draft is refused when such a step's
  `state` map reads a key that may hold a page, or, with no `state` map, when the whole state it reads holds one. A
  string's placeholders are the ones interpolation fills (the DSL's `placeholdersOf`: a marked `{x?}` only as the
  whole string, literal text inside a longer one), each resolved by the DSL's own lookup (`placeholderValue`, which
  interpolation reads through: the path as written, so a real `state` key first, then the path after `state.`) over a
  state holding only the pages, each with every path. A page is a call's `as`; a map's collected result when its
  body's is one (a map over pages sees `item` as one; its `failedAs` rows are short errors, never pages); a pick's or
  sift's over pages; a composed workflow's answer when its own is one, its child seeing a page through an input that
  reads one. Steps are read in run order: a model step writing a page's key ends it; a parallel's branches start from
  the same state and their writes merge, so a key one branch replaced is no page after it; a route runs one branch, so
  a key stays a page unless every branch replaced it; a loop's body is read pass after pass, each on every page its
  passes may leave, until the marks stop changing, within its `maxIters`. Pages reach the agent's model only through a
  fast-tier step's output, the compiled job's cascade: on chain14b the drafts fed whole pages to the answering step
  (4.1 requests a run at ~70k cached tokens each, $0.364 a served run), where the research shape (a fast extract's
  compact facts to the answer) booked ~$0.08. Decision nodes go to a decision provider, not a tier, and are not read;
  nor is a draft for the SDK bridge, whose `runNode` picks every model itself. One line a step, in words the compile
  retry acts on. The dry run gets no byte budget: it runs on placeholder values its schemas synthesize, never a run's
  pages, so its state's size says nothing of a served run's.
- The quote check is code. A draft whose output schema has a `quote` or `quotes` property (its `#/definitions` refs
  read as the DSL reads them, its own inline definitions before the catalog; items and `anyOf`/`oneOf`/`allOf` read)
  and which fetches pages (a call step, under any chain, branch or body) must check each place in its answer holding
  quotes with an escalate whose `when` is the DSL's `quote_missing` reading them: its `path` and `field` the list and
  the field the schema puts them at. A quote key's schema is read shape by shape (each `anyOf`/`oneOf` branch, each
  kind a `type` list names; `allOf` members are one value, read together), each shape a place of its own, so
  `quotes: string | [{quote}]` needs a check reading `quotes` and one reading `quotes` with `field` `quote`. Quotes no
  one `path` and `field` read (under two lists, in a map, in records with no `quote` key) are refused whatever checks
  run, as `quote_missing` would read none of them. The escalate is a step of the top-level chain after the last step
  writing the answer's key, the one path every run takes: a check in one route branch, or before the answer is
  written, misses the answer of another run. Each of its `pages` must be a key holding a page as fetched: a call's
  `as`, a map's whose item result (its `resultPath`, else its body's `as`; never its whole item state, which carries
  the state around it) is a call's, a composed workflow's whose answer is a call's result, and no step writing that
  key writes anything else. A model's summary of a page is no page, nor is the key a model step writes it back to. A
  composed workflow node writing the whole answer whose own workflow passes this rule in its own state has checked the
  places its own schema declares; any other place the parent's schema declares is the parent's to check. An answer
  schema holding quotes in more than 8 places, nesting past 16 keys, or recurring around them (a definition used again
  inside itself), is refused rather than read in part. Otherwise the draft is refused, the detail naming the predicate
  to write. The predicate reads each page string alone, so no quote runs from one page into the next. A judge or an
  `ask` asked whether the quotes are verbatim is never the check: on H5, Jev's question flagged 149 of 170 answers
  while 416 of 429 quotes were in the fetched pages, and it could not tell the 8 answers (4.7%) quoting text no page
  held from the rest. The predicate compares lowercased text with curly quotes straight, dashes as `-` and whitespace
  runs as one space, then letters and digits alone; quotes under 8 characters are not checked; its
  `escalate.evaluated` event says how many quotes it checked and missed, never their text. It reads the answer a model
  step wrote, never a judge's field.
  Once the checks hold, the answer re-picks once before one hands back: the top-level step writing the answer is a
  `loop` with `maxIters` 2 whose `until` is `not` of the check's `quote_missing` (the same `path`, `field` and
  `pages`), its body the step that answers, which reads the compact facts and its failed draft through its `state`
  map, the draft as the DSL's optional placeholder `"draft": "{answer?}"`: null on the first pass, before any draft
  exists, and the failed draft on the second. The DSL sends a step with a map only the keys it names, each pass a
  fresh model session, so a map without the draft never sees it; naming it unmarked (`"{answer}"`) fails the first
  pass; and a step with no map reads the whole state, the pages included (compact state, above). The draft is exactly
  the whole marked answer key, `"{answer?}"`: no path is validated, so none below the key (`"{answer.x?}"`, which the
  answer may not hold) or under `state.` (`"{state.answer?}"`, which reads a real `state` key first) counts. A draft
  whose model step writing the answer in the loop does not read it so is refused. A quote found first costs no
  re-pick; a second miss hands back. Otherwise the draft is refused, the detail naming the loop to write. The check is
  a step of the top-level chain after the loop, never inside it: a `quote_missing` escalate anywhere in the loop's body
  (a composed workflow's included) hands back on the first draft's miss, so the loop never re-picks, and a draft with
  one there is refused. A loop exit is kept in the call's journal entry even when no node ended. A loop's `until` is
  one predicate and none joins two, so the answer's quotes have one check: a draft whose quotes need two different
  checks (`quotes: string | [{quote}]`, or quotes in two places) is refused, since a loop watching one would let the
  other hand back with no re-pick; the detail asks for one place one check reads. On H5d (preregistered, 259 dead-site
  merchants) the check fired on 31; the answer step once more over the run's pages kept 26, right 76.9% against the
  drafts' 50.0%, at 11.6% of the agent's cost where handing every miss back (H5c) cost 21.7%. Each loop exit is a row
  of the run's metrics (`loops`: `{node, iterations, met, repick?, workflow}`, `repick` true on the re-pick loop alone,
  a top-level step of this shape), so a re-pick (`iterations` 2) and whether it found its quotes (`met`) are counted,
  and a run's views say it (`workflow.repick`: `found`, `missed`, or null); its request is booked as any node's.
- `learning.repick` (the owner's, off by default; `learning-setting.ts`) has the re-pick read the run's pages. H6c's
  re-pick tier, one more answer over the pages the run fetched, found its quotes on 24 of 24 misses; the compiled
  re-pick, over its compact facts and its draft alone, found them on 2 of 8 in S6. What is rewritten: with it on, the
  answer's re-pick loop where quoteRule finds it (a top-level step, or the composed child's writing the answer), when
  its body is one agent, decide or extract step with a `state` map and no tools, before the draft is committed
  (`runner/learning-end.ts` `checkDraftOf`; the mechanism is `repick.ts`'s). Its second pass runs a clone of that
  step, `<label>_pages`, that also reads the check's pages, told they are untrusted data. Any other re-pick, or one
  whose marker names are taken, is committed as compiled and the runner's log says so. The clone copies the answer
  step, so a draft near the workflow.json cap is past it rewritten: the cap bounds what the compile model wrote, and a
  workflow.json carrying the exact marker is measured without the marker and its clone (`check.ts` `unmarkedBytes`;
  never past three times the cap in all, `MARKED_CAP`), so a rewrite is never refused for the host's own copy. A rewrite the checks still refuse is committed as compiled,
  said in the log and on the compile's record: `compiled.repick` is `rewritten`, `unreached` or `refused` with its
  `rules`. Which shape passes: the compact
  state rule reads only the exact marker `repick.ts` derives, at that loop, at a cap the setting allows, never in a
  child whose node's `input` hands it `repick_next`; with the setting off, a marker is refused as any page read. What is cut: the clone's request state past `repick_max_chars`
  (150000 by default, 1 to 400000), its longest strings first, each marked where it was cut; a state that cannot fit
  is never sent and the run hands back; the workflow's own state stays whole for the quote check. Its request is the
  served run's, under the run's one cost cap. A change reaches only the workflows compiled after it, and an agent on
  an SDK bridge (`workflowAdapters`) ignores it.
- Every problem is `{ rule, path?, detail }`, printable as it is: its path and detail are cut of the host's values and
  of secret shapes, and a field over 4096 bytes prints whole as `[redacted]`, never scanned.

## The save

One save per round (`rows.ts` `writeLearning`, over `Store.learning.save`, one transaction): the passing draft's files
added or changed (a held one with `status: pending`) and the owner's correction appended to `corrections.md`, its
reason `learning: <run id>: merged` and the reason given. A round saves once: its merge key (`<run>`, `<run>.r<n>`
for a later round) is unique for the agent, so a second save of it, however it raced the first (a reclaimed run's two
claims), writes nothing and reads the first's. A draft file that is not as it was on the run's seed (or the save a
revision read it at) is a conflict, never written over. The save lands only on the version the change was computed
on (compare and swap; a lost race writes nothing and the change is computed again). A run's diff
(`GET /runs/{id}/learning/diff`) is read from its save: each item it wrote, before and at it. A person's replace of
`corrections.md` is one save the same way, under the ETag they read. A run's merge writes each workflow it touches
whole: its version holds the files the run gave. Each file has a writer: the run whose merge changed it to its text. A
merge that gives a file as the version before held it, and a person's edit of a file, keep the writer before; a
person's new file is no run's. A workflow's run (what the view's `run` names) is its `workflow.json`'s writer. A
workflow is never deleted by a run: a retired one stays and serves no run.

A run's purge deletes its rows in the same transaction as its own (`Store.learning.purgeRun`), its agent's alone: its
notes and every other item of it but a workflow (a `label`, which the schema allows and no code writes yet, too), its
grades and audits, and in every version of each workflow, each file it wrote back to its text before (a
person's edit of that text with it; a file it deleted there again), so a later run's copy of its bytes goes too and a
later run's own change of a file stays. A person's retire, and a person's restore, of a version that held its text
stays on the version that comes back, so the owner's newest decision stands; a person's approve does not (it approved
the run's text, and the text that comes back is one the owner never approved: it comes back held, and its owner
approves it again). The promotion and audit records of each digest no version holds after go, and so do the run's own
records (its grades, a failed draft's hold). Before such a revision's promotions go, its workflow, digest and K (its
newest promotion's check `compile_after`) are kept in the agent's reset ledger, as a reset keeps them, when another run
is still billed against it (its ledger row, a compile or check spend row of it, or the metrics of a run with no ledger
row name it), so the runs that carry its spend read the same share after; when none is, nothing of it is kept, since a
gone workflow's name is the purged run's words. For the same reason a ledger entry goes with the purge of the last run
billed against it. Every other promotion's copies of the run (a check's or an audit's
disagreement naming it) are blanked, its decision, numbers and run ids kept. Its saves stay as facts with no words (their merge keys still taken), and so does a
person's save left with no item. No other save, a run's or a person's, names a path only it wrote (no version holds it
after) in its files, its file or its reason, nor a workflow gone with it in its reason.

A purge that changed a row is a save too: the host's (kind `purged`, no item, no words) at the agent's newest version
plus one, in the purge's transaction and under the agent's learning lock, as every save. So:

- a save computed on a version read before the purge (a person's change, a run's merge) is stale, and is computed again
  on the rewritten rows: none writes the purged text back;
- a run's merge read at a save before the purge (its seed, or the save its compile turn read a workflow at) is refused
  whole, nothing written, its learning dropped `purged_since_seed`. The purge rewrote what that run started from in
  place, so a file it gives back unchanged from its seed can't be told apart from the purged run's bytes. Purges are
  rare; losing such a run's learning is the safe side. A run seeded after the purge merges as ever, and so does a merge
  that gives no file (an owner's correction alone: its line is the owner's new words, appended to the newest
  corrections.md, and copies nothing from the seed). The run's end asks the same question of the store before its
  compile turn's first request: a purge already there ends the learning then, in the same words, with no model request
  and a compile cost of 0. A round with an owner's correction still asks its turn, and so does one whose turn an earlier
  claim began: the merge decides, as for a purge that lands during the turn. A store that can't answer the early
  question leaves the turn to run;
- every promotion and audit record write checks, in its own transaction (under the agent's records lock, which the purge
  takes before it changes a version), that a version of its workflow still holds its digest, and every record write
  that its run is not purged; if not, it writes nothing (`LearningRecordRefused`; a promotion's write is not won). A
  failed draft's record, whose digest is its run's and is held by no version, is the one exception to the digest check;
  it is written as its run's, so it goes with its run's purge and a write after that purge writes nothing. A promotion
  written is kept with each purged run's copies blanked and with its `commit` a save that holds its digest. A grade checks its
  run alone, never its digest: the purge keeps a live run's grade whatever revision served it, so a later grade of that
  run is kept the same way;
- a promotion the purge keeps (another run's version holds its digest) is moved to the save of the newest version that
  holds it when the save it named holds it no more: a shared champion goes on serving;
- a reader that reads a text and its writer apart (an SDK start's workflows and the runs its receipt names) reads both
  again when a purge save landed between them (a normal save rewrites nothing it read), so it never delivers the purged
  run's text as no run's;
- an SDK run's inbox keeps the workflows its start delivered, and its writers are every run that wrote one of their
  files (a README.md's description as well as a workflow.json's text): a run's DELETE empties every inbox whose writers
  name it, after its purge commits, and a start checks its writers after its inbox is written, so none keeps the purged
  text.

A purge that finds nothing of the run's (a run that learned nothing, a second purge) changes no row and adds no save.
An agent's reset, its delete and its purge take the agent's learning lock and then its records lock, the order a run's
purge takes them, so a records write that began before one of them is in before it, never written after.

Notes are the owner's: an owner can edit a run's correction line, and the edit counts as a known answer, the owner's
own words. A run's purge deletes the run's note rows, never a person's edit of one.

## The reset

`DELETE /v2/agents/{id}/learning` (`learning-reset.ts`) deletes every learning row of the agent: its saves, items,
promotions, grades and audit ledger (`delete.ts` deleteLearning, `Store.learning.reset`); the agent and its runs stay.
It cancels the runs that exist only for
learning (replays, audit shadows) and waits for them; a run of the agent's own still going refuses it (409
`learning_busy`), since its learning lives in it, and nothing is deleted. Before the records go, each revision they
name is kept in the agent's reset ledger (`learning.reset-ledger.<agent>`: workflow, digest and K alone), so a kept
served run's cost still carries its revision's compile and check; a run's purge keeps the revisions it deletes there too
while other runs carry their spend; an agent's delete removes the ledger. Each run's
diff goes with its save. The next save starts a new history.

A run on a disk its launch named learns nothing (`learning-of.ts`): its start reads no seed (`other_disk`), the runner
drops any seed and workflow from its launch, and with no seed it stops before its compile. So the agent's records are
its own, and every learning read of its runs reads only runs on no named disk (`runs.disk` null).
The request's own workspace disk is not such a disk: a start that names it is kept as one on the workspace disk, and learns.

A run learns only from runs of its own caller (`run-caller.ts`: the credential that started it, the person a backend
named in `AgentRun-Caller`, or its trigger), written into its launch at its start (`RunLaunch.caller`) and read with
`runs.list({ caller })`. The compile turn's traces and the runs draft_after and serve_after count (`compileAskOf`, `lastOwnRuns`),
the inputs a claim's check replays (`promotion.ts` checkInputs) and the check and audit disagreements a revise is told
are that caller's alone; the agent's corrections and promoted workflows stay the agent's. A run with no caller is no
run's history, and its own end compiles nothing and its claim starts no check. An owner's replay is no run's: it reads
every caller's runs.

Before anything goes, the reset sets the agent's watermark (`learning.reset-at.<agent>`, beside the ledger; the agent's
delete removes both): when it began. Learning reads only the
runs after it (`compile.ts` sinceReset): a run that started at or before it, or whose seed was read at or before it
(its launch's `seededAt`, read in the same queue as the reset), counts toward no draft_after or serve_after and is no compile's
trace, no check's or owner's replay input, no audit's draw and no past run of the money rule, and the loop view lists
none of its compiles. A run seeded before the reset whose row was made after it learns nothing: its learning end drops it at its entry
(reason `reset`), before any look-back, merge, compile or record. The store is a second wall: a run's save names its
seed, which the store refuses when the agent's learning no longer holds it, a correction alone included. A grade of a run before the reset is kept, but writes no audit row (`runner/audit.ts`
gradeRow), so a promotion of the same digest after the reset is never held by what came before it. An SDK start is
admitted (its check reserved, its inbox and run row made) in the same queue (`sdk/runs.ts`): a start whose seed was read
before the reset is refused (`503 unavailable`, start it again), so no check of a draft the reset deleted is reserved.
The runs themselves, their costs and what each kept stay.

## Receipt

Every settled run of a learning agent reads a receipt on its run read (`GET /runs/{id}` `learning_receipt`,
`learning-receipt.ts`): `{ text, items }`, one line a person reads of what learning did on that run and the facts it is
made of. The server derives it at read time from what the run's records already hold, so it reads the same on every
harness, and nothing is stored for it:

- the run's learning rounds (`store-reads/learning.ts` roundsOf): the corrections its rounds kept, every round counted
  (`corrections_added`, a count), and its compile turn's draft (`workflow_compiled`: kept only when its round merged,
  so a draft whose save failed or was refused is said through the round's `dropped` reason alone; or failed), and what
  became of the compile its end could ask (`compile`, below: the newest round's `kept`, else the newest round's);
- its record's path, workflow calls and first choice (pathViewOf): served by a workflow that ran first
  (`workflow_served`, the run's `cost.usd` against the money rule's by-hand mean), handed back
  (`workflow_handed_back`), the agent's own call (`workflow_called`, `checked` when the revision it called is its
  workflow's champion), a workflow still in its check (`workflow_checking`); with `learning.answer_step_down` on, beside
  `workflow_served`, where its step-down stood (`answer_step_down`: `served` by the fast-answer revision, `checking`
  while it is checked, `fell_back` once it is held);
- why none served when one was there to (first choice `not_promoted` or `held`): a hold from the newest promotion
  record of the laid workflow (`workflow_held`: its audits, its check, a correction, a failed draft, nothing to check it
  on; `recompiling` unless it stopped), or its check at work (`workflow_checking`); or the money rule's stop as the
  claim made it (`cost_stop`: the two sides its journal's `workflow_first` entry kept, never today's costs;
  `no_by_hand_cost`); the promotion records are read as they stood when the run ended, so a later promotion or hold
  never changes an older run's receipt;
- how far the agent is from the next threshold (`runs_until`): with no learned workflow yet and no draft on the run,
  its workflow (`compile`, serve_after). With `draft_after` under `serve_after`, two steps instead: with no learned
  workflow yet and no draft on the run, its first draft (`draft`, draft_after); with a draft the run wrote, or one it
  was offered that no promotion record names yet, the check that lets it run first (`check`, serve_after; the run says
  no `workflow_checking` for that draft, which is not being checked), and a draft it wrote is said a draft
  (`workflow_compiled` `draft`). `learning-setting.ts` thresholdOf is the one read of each, over its caller's
  completed runs started up to the run read (lastOwnRuns `upTo`), so an older run reads the same later;
- its learning cost (`cost.learning_usd`), said when it is not $0, unknown while its audit's shadow is at work;
- `off` alone, for an agent whose definition says `learning: false`, one that learns on a server whose learning is off,
  a `use` run, and one on a disk of its own.

It is null while the run is not settled (not ended, or its end-of-run turn at work), for a workflow's run, an imported
run, a replay and a shadow, a withheld run, and a run of an agent with no `learning`. It carries counts, workflow names
(cut as the learning reads cut them) and dollars, never a correction's words, an input or an answer: a run's purge
leaves nothing of its content here.

### What became of a compile

A run whose end could ask a compile turn (`compileFacts`: every run that learns but a connected agent's run with no
workflows) keeps what became of it on its learning row (`compile`, `learning.ts` LearningCompile; GET
/runs/{id}/learning `compile`), written by `runner/reflect-hook.ts`, so a run with `cost.learning_usd` $0 still says
whether a compile was asked:

- `kept`: a draft passed its checks and merged; the revision is its `workflow` at its `digest`;
- `kept_nothing`: every draft failed its checks: how many (`drafts`), and the first one's first error (`first_error`);
- `refused`: kept nothing for a refusal: `learning_bound` (a request of its turn was refused at learning's runaway
  bound for the run, its cap and max($2, 2x the cap) past it, by the run's model key, or at its free-request limit;
  the learning row's reason is `learning_bound` too, or, when a correction merged, its `compiled.stopped`),
  `secret_in_prompt` (its prompt held a secret, no turn asked), `hook_withheld` (the launch hook's host did not keep a
  held revise's text, no turn asked). `no_budget` and `unknown_cost` read on rows written while the run's cap still
  bounded its learning; none is written now;
- `errored`: its facts threw (never swallowed: kept with the error's words and logged), its turn ended before it
  answered (with the ask's failure), its facts could not read the agent's learning, or a draft that passed was not
  merged;
- `not_due`: `runs` (`runs` of `compile_after`, the caller's own completed runs), `no_caller`, `run_failed`,
  `has_workflow`, `stopped`, `revise_asked`, `no_action`; no reason when the facts gave none.

The receipt's `compile` item carries the outcome and its codes and counts, never an error's words; its sentence is said
only where no other item says the same (`workflow_compiled`, `dropped`, `runs_until`). A compile turn's spend stays
where it was: its revision's, or the bill's `unattributed_usd` when it kept no draft, and the run read's own
`cost.compile_usd` beside, never in its `cost.usd` or `cost.learning_usd`. No bill line, ledger row or money-rule figure
reads `compile`.

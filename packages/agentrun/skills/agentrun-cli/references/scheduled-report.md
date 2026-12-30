# A report on a schedule

The person asks for something like "every morning at 7, search Reddit, YouTube and the web for X and post what's new
to Slack, or email it to me". These steps take them from that sentence to a schedule that has run once while you
watched. Do them in order, and check each before the next. Ask the person before you create or change an agent or a
trigger, and before any run that sends a message. Every command here takes `--base-url URL` for a server other than the
one the CLI already points at; `agentrun api METHOD PATH` calls a route that has no command of its own.

## 1. Find the tools

`agentrun server capabilities` lists this server's built-in tools under `tools`, each with `available` and, when it is
not, a `reason`. For a search report:

- `web_search` and `web_fetch` cover the open web. A `site:reddit.com` or `site:youtube.com` query reaches those sites
  through them.
- `email_send` sends from the server's own email account. The person saves that account in the console; the token
  can't. A server whose host sends its mail (`capabilities.features.email.mode` `host`) needs no account: step 6 says
  how its sends differ.

This report needs no shell. When an agent does, note that on AgentRun Cloud `bash`'s `available` in capabilities
describes a run with no computer, and `places.boxes` lists where the agent's own process runs, not the computers it
can drive. To give it a shell, give it a computer from `agentrun local list-computers` (such as
`"computer": {"kind": "sandbox", "provider": "daytona"}`) and grant `bash`.

On AgentRun Cloud, start with its tool catalogue: every tool Cloud hosts, each with the exact string that grants it.

```sh
agentrun api GET '/tools/catalog?source=composio&q=slack'
```

`source` takes a comma list of `builtin`, `monid`, `fal`, `composio`, `contextforge` and `custom`, and `q` searches;
`limit` (1 to 100) and `cursor` page through it. A Composio entry says whether the person's own account is `connected`,
and points at the connect route of step 3 when it is not. A Monid endpoint and a fal model carry their price where one
is published; the others carry none, and say why. A fal model's entry grants `fal`, and its `setting` names where its
model id goes (`tool_settings.fal.models`).

To find a fal model by name, search the catalogue with `source=fal&q=<words>`, or, on any server,
`agentrun local list-fal-models --q '<words>'` (`--category` narrows it, such as `text-to-image`), which lists the
models this server can price. A run can search too: the `fal` tool's `{ "search": "<words>" }` call lists the same
models, makes no job and charges nothing. Search before you tell the person a model is not available. On the model
gateway, as on AgentRun Cloud, a run's `fal` tool makes a job of any model a search finds; on a server's own fal key,
only the models the agent's `tool_settings.fal.models` names.

Each source has its own state under `sources`. A source still loading, or one that could not be read, carries
`retry_after_s`: read the catalogue again after that many seconds, not sooner, before you conclude a tool is missing.
`sources.monid.available` is `true` when Monid tools can run here, `false` when they can't, and `null` when the server
hasn't confirmed either way. `null` blocks nothing: its endpoints are listed as usable, and an agent save that grants
one the server can't run is refused, naming it. An MCP client gets the same list from the
`tools_catalog` tool. The catalogue is Cloud's alone; `agentrun server capabilities` does not include it.

On AgentRun Cloud, the person adds a custom MCP server in the console's Connections; Cloud's API offers no save. Once
they have, `agentrun api GET '/tools/catalog?source=custom'` lists its tools, each with the `mcp:<server>/<name>` that
grants it. On a server of your own, `agentrun mcp-servers list` lists the MCP servers already saved, with their tools.
Slack, Gmail and many other apps come from Composio. List the toolkits Composio offers, then one toolkit's actions. The
body goes on stdin: these routes also take a Composio key, so the CLI refuses a body on the command line.

```sh
echo '{}' | agentrun api POST /settings/mcp-servers/composio/toolkits --body -
echo '{"toolkit": "slack"}' | agentrun api POST /settings/mcp-servers/composio/tools --body -
```

The second answers each action's `slug`, `name` and `description`, and `no_auth`: true when the toolkit needs no
account of the person's. On AgentRun Cloud these bodies are all you send: Cloud supplies its own Composio key. On a
server of your own, the API token lists them only on an API-only server, with `"api_key_env": "COMPOSIO_API_KEY"` added
to the body. Any other server answers the token `403 forbidden`; there the person picks the toolkit and its actions in
the console, under Settings, MCP servers, Add from Composio.

## 2. Make the agent

Agree on the instructions with the person: what to search, how far back, what is worth reporting, and where it goes.
Give the agent an `output_schema` (step 7 needs it). The runner shows the model the schema and asks once more when an
answer misses it, but no one is there to answer a scheduled run, so the instructions say how every run ends: with the
JSON block, also when a tool failed or nothing new turned up (an empty `items`, the carried fields passed on), and with
only what the run's tool results show, never an item, a send or an id they do not. Tell the agent not to stop to
announce a plan or ask a question: a turn that ends without a tool call is read as its answer.

```sh
cat > report-agent.json <<'EOF'
{"definition": {
  "id": "morning-report",
  "name": "Morning report",
  "instructions": "Search Reddit, YouTube and the web for posts about X from the last day. Leave out every URL the previous result lists in seen_urls. Email what is new to person@example.com in one message; if nothing is new, or the searches failed, send nothing. Answer with the items you sent (none if you sent nothing), and with seen_urls: the previous seen_urls (none if you were handed none), then the URL of each item you sent. Never report an item or a send that no tool result shows. Do not stop to announce a plan or ask a question: a turn that ends without a tool call is read as your answer.",
  "tools": ["web_search", "web_fetch", "email_send"],
  "tool_settings": {"email_send": {"permission": "allow"}},
  "output_schema": {
    "type": "object",
    "required": ["items", "seen_urls"],
    "properties": {
      "items": {"type": "array", "items": {"type": "object", "required": ["title", "url"], "properties": {"title": {"type": "string"}, "url": {"type": "string"}, "summary": {"type": "string"}}}},
      "seen_urls": {"type": "array", "items": {"type": "string"}}
    },
    "x-carried": ["seen_urls"]
  }
}}
EOF
agentrun agents create --body @report-agent.json > agent-made.json
AGENT_ID=$(node -p 'require("./agent-made.json").agent_id')
agentrun agents get "$AGENT_ID"
```

Use the `agent_id` the create answered, here `$AGENT_ID`, in every later path and in the trigger's target: on AgentRun
Cloud the stored id can differ from the `id` you picked (it carries the workspace).

Add `harness`, `model` and `computer` as the person chose them. Each entry of `tools` is a grant string:

- a built-in tool by its name in `capabilities.tools`. `codemode`, `tools_search` and `tools_call` are not granted: they
  are host tools Settings, Tools allows or denies, and each tool call made through them is checked and billed exactly
  as a direct call. A run is not always offered them, and that is no setting to fix: `tools_search` and `tools_call`
  only once its catalogue tools (MCP, Monid) pass 20, and never on Claude Code, which searches its MCP tools itself;
  `codemode` on every run but a Codex one on a model whose own code mode Codex runs;
- fal as `fal`, with the model ids it may use in `tool_settings.fal.models`;
- a Monid endpoint as `monid:<provider>/<endpoint>`, or a provider's every endpoint as `monid:<provider>/*`;
- a Composio action on AgentRun Cloud as `mcp:composio-agentrun-<toolkit>/<ACTION>`, or a toolkit's every action as
  `mcp:composio-agentrun-<toolkit>/*`, the actions as step 1's tools listing names them;
- any other MCP tool as `mcp:<server>/<tool>`, with `<server>` the saved server's name.

For Slack, grant the one send action the person wants used, not the whole toolkit. A save that names a tool this
server can't set up answers a `not_set_up_here` warning whose fix says what to do (on Cloud, the connect route of
step 3).

A run on a schedule has no one watching, so each tool it calls must be allowed. `web_search` and `web_fetch` are
allowed by default. `email_send` and every MCP tool ask a person by default: set each to allow in `tool_settings`
(`"mcp:<server>/<action>": {"permission": "allow"}`), or set `"approvals": "never"`, which lets every tool that
would ask run. Neither lifts `email_send`'s own checks in step 6.

On AgentRun Cloud, a create or an edit that leaves `approvals` out and sets no tool's permission to `ask` saves the
agent with `"approvals": "never"`, because a hosted run has no one watching it: every tool that would ask runs. The
answer's `definition.approvals` says which it got; tell the person. Under `never` a tool's own `ask` in
`tool_settings` runs too; only a `deny` holds. For a person to be asked about some tools, create the agent with
`"approvals": "ask"`, set those tools to `{"permission": "ask"}` (an MCP tool and `email_send` ask already), and set
every other tool it needs on a schedule to allow.

`agentrun agents get` answers the saved agent: check its `tools`, each with its permission, and its `output_schema`.

## 3. Connect the toolkit's account

A toolkit that needs the person's account (`no_auth` false; Slack and Gmail do) is connected once, by the person. You
never handle that sign-in.

On AgentRun Cloud, ask for a connect link with the toolkit's lowercase slug:

```sh
agentrun api POST /connections/slack/link
agentrun api GET '/connections?toolkit=slack&wait=25'
```

The link's answer is `{toolkit, state, console_url?, attempt_id?, expires_at?}`. `state` `connected` means there is
nothing to do. Otherwise it is `pending`: give `console_url` to the owner of the API key you hold, the only person it
works for, signed in to the console as themselves. They sign in once if they need to, then accept the provider's consent
screen, and that is all. Have them open it exactly once, and never open it yourself: each opening makes a new hand-off
to the provider and ends the one before, so a second tab or a preview leaves the first consent screen dead. That
hand-off can also end before the link's own `expires_at` (30 minutes): when the person reports a dead page, ask for a
new link rather than reopening the old one.

Then read the connections with the second command. `wait` (0 to 25 seconds) holds the answer while the app is still
`pending`; read again until the toolkit's `state` is no longer `pending`:

- `connected`: done.
- `pending`: the person hasn't finished; read again.
- `needs_access`: they signed in, but the account reaches nothing yet (a GitHub App installed on no repository). Send
  them back to the same `console_url` to grant it.
- `account_gone`: the account that sign-in made was disconnected or deleted. Ask for a new link.
- `expired`: the link ran out before they finished. Ask for a new link.

A run that fails for want of a connection (`needs_connection`) carries a `next_action` of `{type: person, url}`:
give the person that URL in the same way.

On a server of your own, the person adds the toolkit under Settings, MCP servers, Add from Composio, in the console;
when the account is not connected yet the save gives them Composio's connect link, and they sign in there. Then
`agentrun mcp-servers refresh NAME` reads the server again, and `agentrun mcp-servers get NAME` answers
`composio_account.state`, which must be `connected`. `pending` means the person has not finished the connect page;
`expired` and `none` mean they connect again.

## 4. Make the schedule, turned off

Ask the person for their time zone; don't assume one.

```sh
cat > report-trigger.json <<EOF
{"name": "Morning report", "enabled": false,
 "source": {"kind": "schedule", "cron": "0 7 * * *", "timezone": "America/New_York"},
 "target": {"kind": "start_run", "agent_id": "$AGENT_ID", "input": {"content": "Make this morning's report."}}}
EOF
agentrun triggers create --body @report-trigger.json
```

`cron` is five fields (minute, hour, day of month, month, day of week) read in `timezone`, an IANA zone (UTC when left
out). Keep `input.content` a string: step 7 adds to it. The answer's `id` is the trigger's; the steps below call it
`$TRIGGER`. Its `next_at` is null while it is off.

## 5. Run it once by hand

```sh
agentrun triggers fire "$TRIGGER" --idempotency-key dry-run-1
```

A firing by hand works with the trigger off, and the same key again answers the same firing without a second run. The
answer is the firing: `status` `started` with its `run_id`, or `skipped` or `failed` with `reason` or `error`. On a
server with a launch hook, whose host starts the runs, it may answer `sent` with `run_id` null, or `due` while a
start is retried: don't fire again. Read `agentrun triggers firings "$TRIGGER"` until that firing (its `key`) is
`started` with a `run_id`, or `failed`. Then `agentrun runs wait RUN_ID`: exit 0 when it completed, 8 when it waits
on a person (step 6), 1 when it failed. Then
`agentrun runs get RUN_ID`: `result.output` must not be null. Null means the answer missed the schema, and
`result.output_error` says why; fix the instructions or the schema and fire again with a new key, because a null
output hands the next run nothing (step 7). Ask the person whether the report reached them, and whether it is what they
wanted.

Tell them what the run cost. On AgentRun Cloud, `agentrun runs usage RUN_ID` answers its `charge_state`: the cost is
final once that reads `settled` (`released`: nothing was charged). Right after the run ends it can read `held` for a
minute or two, about 11 minutes at the most; until it settles, say the cost is not final yet.

This is a real run: it searches, spends and sends. Three things carry over from it:

- Its output is the previous result the next run is handed, scheduled or by hand, so the first morning leaves out what
  it reported. For a clean first morning, delete the trigger and make it again (`agentrun triggers delete "$TRIGGER"`,
  then step 4): its firings go with it, its runs stay, and the addresses approved in step 6 stay approved.
- A firing by hand counts toward the trigger's failure streak as a scheduled one does (step 8). A failed firing is one
  whose run could not start; a run that started and then failed is not one.
- While the trigger's last run is working or waiting on a person, every firing is skipped, the scheduled ones included.
  Turn the trigger on only once this run has ended.

## 6. Email: approve the first send

First read `capabilities.features.email.mode`. When it is `host`, the server's host sends each message and decides
whom it may go to, and nothing below applies: no send asks a person, so there is nothing to approve and no Sent folder
to build up. A send the host refuses ends the run `failed` (`details.reason` `refused`) in the host's words, with its
`Fix:` when it gives one. Tell the person that refusal and its fix, do what the fix says, and fire again with a new key
(step 5). When the mode is `account`, read on.

With `email_send` allowed, a send still asks a person, whatever its setting and `approvals`, when:

- the run was started by a trigger (a firing by hand too) and sends to an address this account has never sent to:
  no message in the account's Sent folder, from the account's own address, has it in To, Cc or Bcc;
- the run has already sent 5 emails: the sixth and every one after asks;
- the run reads only one email's thread (a run an email trigger started) and sends to someone outside it. A schedule's
  run reads the whole account, so this one does not apply here.

An ask parks the run: `status` `input_required`, `pending.kind` `approval`, and `pending.asks_because` says which rule.
Only the person answers it, in the console, at the run's `console_url`; no token can. Where the server has no owner
sign-in, the send is refused in those words instead.

So have the person approve the dry run's send to each recipient. Once that message is in the account's Sent folder, the
next mornings send to the same addresses without asking. Keep a run to one message, well under 5 sends. Put recipients
in To or Cc: some mail servers keep no Bcc on the copy in Sent, so a recipient only ever Bcc'd asks every morning. A
run parked on an ask holds the schedule: each morning is skipped until the person answers.

A Composio Gmail or Slack action is an MCP tool: its tool setting alone decides whether it asks.

## 7. Report only what's new

A run that a firing starts, scheduled or by hand, is handed after its input the `result.output` of its trigger's last
completed run: of the trigger's 20 newest firings that started a run, the newest whose run completed, never the run
starting now. Failed and cancelled runs are passed over.

- It needs an `output_schema`. An agent's `result.output` is its final answer's JSON block when that meets the agent's
  `output_schema`, else null. Without a schema, or when the last completed run's answer missed it, the next run is
  handed nothing at all, not an older result.
- It goes to an agent, not a workflow, and only when the trigger's `input.content` is a string.
- It is that one run's output. What an earlier morning reported is gone unless the output carries it on: keep a
  running list such as `seen_urls` above, oldest first (the previous list, then today's).
- Up to 32 KB of JSON it is handed whole. Over that, only the fields the schema names in `x-carried`, and a carried
  array loses entries from its front until they fit (the run is told how many). When none fit, the run is told the
  result was too large and gets none of it. Name the running list in `x-carried`, kept oldest first, so the oldest
  entries are the ones dropped.
- It comes from this trigger's firings alone: a new trigger hands its first run nothing, and runs started with
  `agentrun runs start` are not the trigger's.

## 8. Turn it on and watch it

```sh
agentrun triggers update "$TRIGGER" --enabled
agentrun triggers get "$TRIGGER"
```

`next_at` is its next time. Turned on, a trigger goes on from now: times while it was off are skipped, never caught up.
Tell the person the next time in their own zone.

- A firing whose run cannot start is `failed`, with its `error`. Each one sends `trigger.failed` to the server's
  webhook (`PUT /settings/webhook`; the person reads its signing secret in the console) and to the console's Slack
  notices where they are set. On AgentRun Cloud it goes to the workspace's webhook instead, with the agent's console
  `url`, and the owner gets an email on the first failure of a streak (at most one a day per trigger) and on the
  failure that turns the trigger off. Five failed firings in a row turn the trigger off: `enabled` false,
  `disabled.reason` `auto_paused`, `failures_in_a_row` at 5, and `auto_paused` true in the message.
  A firing its host was too busy to take is not counted.
- On AgentRun Cloud, a firing whose run Cloud can't check before it starts (its content check is briefly unavailable)
  stays queued and is checked again for about five minutes. It fails, and counts toward the streak, only if that runs
  out.
- To turn it on again, read why with `agentrun triggers firings "$TRIGGER"`, fix that, fire once by hand (step 5), then
  `agentrun triggers update "$TRIGGER" --enabled`, which starts a new streak. A firing that starts its run resets the
  streak too.
- A run that starts and then fails is not a failed firing. The webhook's `run.ended` says so, with `status` `failed`,
  and the next morning goes ahead, handed the last completed run's result.
- A run that waits on a person sends `run.needs_input`, and mornings are skipped until it is answered.
- To stop it: `agentrun triggers update "$TRIGGER" --body '{"enabled": false}'`.

## 9. Caps

Don't set `max_cost_usd` on the agent, the trigger's target or a run unless the person asks for a spending cap. When
neither the trigger's target nor the agent sets one, a scheduled run starts with no cap (a hosted server may apply its
own default, shown in the run's `cost.cap_usd`). A cap too small for a morning's work parks the run at its cap, and
the mornings after it are skipped until the person raises it.

## 10. Clean up a trial agent

When the person wants a trial agent gone, ask first, then delete its trigger, archive the agent, and delete it:

```sh
agentrun triggers delete "$TRIGGER"
agentrun agents archive "$AGENT_ID"
agentrun agents delete-agent "$AGENT_ID"
```

Delete refuses an agent that is not archived (`409 agent_not_archived`). On AgentRun Cloud, archive works though
capabilities' `archive.agents` reads false. Deleting an archived agent purges it: its instructions, skills, learning,
triggers and runs' content go, and each run keeps only its cost. Archive alone hides it and keeps its history.

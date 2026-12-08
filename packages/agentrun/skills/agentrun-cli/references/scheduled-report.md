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
  can't.

`agentrun mcp-servers list` lists the MCP servers already saved, with their tools. Slack, Gmail and many other apps
come from Composio. List the toolkits Composio offers, then one toolkit's actions. The body goes on stdin: these routes
also take a Composio key, so the CLI refuses a body on the command line.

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
answer misses it, so the instructions need not spell out the JSON.

```sh
cat > report-agent.json <<'EOF'
{"definition": {
  "id": "morning-report",
  "name": "Morning report",
  "instructions": "Search Reddit, YouTube and the web for posts about X from the last day. Leave out every URL the previous result lists in seen_urls. Email what is new to person@example.com in one message. Answer with the items you sent, and with seen_urls: the previous seen_urls, then the URL of each item you sent.",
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
agentrun agents create --body @report-agent.json
agentrun agents get morning-report
```

Add `harness`, `model` and `computer` as the person chose them. For Slack, grant the send action the toolkit listed,
as `mcp:<server>/<action slug>` in `tools`, with `<server>` the saved server's name.

A run on a schedule has no one watching, so each tool it calls must be allowed. `web_search` and `web_fetch` are
allowed by default. `email_send` and every MCP tool ask a person by default: set each to allow in `tool_settings`
(`"mcp:<server>/<action slug>": {"permission": "allow"}`), or set `"approvals": "never"`, which lets every tool that
would ask run. Neither lifts `email_send`'s own checks in step 6.

`agentrun agents get` answers the saved agent: check its `tools`, each with its permission, and its `output_schema`.

## 3. Connect the toolkit's account

A toolkit that needs the person's account (`no_auth` false; Slack and Gmail do) is connected once, by the person, on
Composio's page. On AgentRun Cloud the person connects it in the console. On a server of your own, the person adds the
toolkit under Settings, MCP servers, Add from Composio, in the console; when the account is not connected yet the save
gives them Composio's connect link, and they sign in there. You never handle that sign-in.

Then check it: `agentrun mcp-servers refresh NAME` reads the server again, and `agentrun mcp-servers get NAME` answers
`composio_account.state`, which must be `connected`. `pending` means the person has not finished the connect page;
`expired` and `none` mean they connect again.

## 4. Make the schedule, turned off

Ask the person for their time zone; don't assume one.

```sh
cat > report-trigger.json <<'EOF'
{"name": "Morning report", "enabled": false,
 "source": {"kind": "schedule", "cron": "0 7 * * *", "timezone": "America/New_York"},
 "target": {"kind": "start_run", "agent_id": "morning-report", "input": {"content": "Make this morning's report."}}}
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
answer is the firing: `status` `started` with its `run_id`, or `skipped` or `failed` with `reason` or `error`. Then
`agentrun runs wait RUN_ID`: exit 0 when it completed, 8 when it waits on a person (step 6), 1 when it failed. Then
`agentrun runs get RUN_ID`: `result.output` must not be null. Null means the answer missed the schema, and
`result.output_error` says why; fix the instructions or the schema and fire again with a new key, because a null
output hands the next run nothing (step 7). Ask the person whether the report reached them, and whether it is what they
wanted.

This is a real run: it searches, spends and sends. Three things carry over from it:

- Its output is the previous result the next run is handed, scheduled or by hand, so the first morning leaves out what
  it reported. For a clean first morning, delete the trigger and make it again (`agentrun triggers delete "$TRIGGER"`,
  then step 4): its firings go with it, its runs stay, and the addresses approved in step 6 stay approved.
- A firing by hand counts toward the trigger's failure streak as a scheduled one does (step 8). A failed firing is one
  whose run could not start; a run that started and then failed is not one.
- While the trigger's last run is working or waiting on a person, every firing is skipped, the scheduled ones included.
  Turn the trigger on only once this run has ended.

## 6. Email: approve the first send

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
  notices where they are set. Five failed firings in a row turn the trigger off: `enabled` false, `disabled.reason`
  `auto_paused`, `failures_in_a_row` at 5, and `auto_paused` true in the message.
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
own default, shown in the run's `cost.cap_usd`). A cap too small for a morning's work parks the run at its cap, and the mornings after it
are skipped until the person raises it.

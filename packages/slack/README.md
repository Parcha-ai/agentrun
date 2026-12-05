# @parcha/agentrun-slack

Puts an agent from your AgentRun, the open-source platform for running agents, in Slack. Mention the bot in a channel and
a run of the agent starts; its text, its tool calls and its final answer stream into the message's thread. A reply in
that thread goes to the same run: it steers the run while it works, answers its question, or follows up once it is done.

The bridge is a small program you run next to your AgentRun. It is built on the [Chat SDK](https://chat-sdk.dev)'s Slack
adapter, and it reaches AgentRun through its public API only: each Slack message is a signed request to a webhook trigger
made with `conversation: true`, which keeps one run per Slack thread (on the server, so a restarted bridge finds the
thread's run again), and the run's timeline is followed back into the thread.

It needs Node.js 24.22.3 or newer.

## Set it up

1. **Create the Slack app** from its manifest ([manifest.json](manifest.json)): open
   [this link](https://api.slack.com/apps?new_app=1&manifest_json=%7B%22_metadata%22%3A%7B%22major_version%22%3A2%2C%22minor_version%22%3A1%7D%2C%22display_information%22%3A%7B%22name%22%3A%22AgentRun%22%2C%22description%22%3A%22Mention%20it%20to%20start%20an%20agent%20run%3B%20reply%20in%20the%20thread%20to%20steer%20it.%22%2C%22long_description%22%3A%22Puts%20an%20agent%20from%20your%20AgentRun%2C%20the%20open-source%20platform%20for%20running%20agents%2C%20in%20Slack.%20Mention%20the%20bot%20in%20a%20channel%20to%20start%20a%20run%3A%20its%20progress%20streams%20into%20the%20thread%2C%20and%20replies%20in%20the%20thread%20steer%20the%20same%20run.%20Approvals%20open%20in%20the%20AgentRun%20console.%22%7D%2C%22features%22%3A%7B%22app_home%22%3A%7B%22home_tab_enabled%22%3Afalse%2C%22messages_tab_enabled%22%3Atrue%2C%22messages_tab_read_only_enabled%22%3Afalse%7D%2C%22bot_user%22%3A%7B%22display_name%22%3A%22AgentRun%22%2C%22always_online%22%3Atrue%7D%2C%22agent_view%22%3A%7B%22agent_description%22%3A%22Runs%20an%20agent%20from%20your%20AgentRun.%20Mention%20it%20with%20what%20you%20want%20done%3B%20reply%20in%20its%20thread%20to%20steer%20the%20run.%22%2C%22suggested_prompts%22%3A%5B%7B%22title%22%3A%22What%20can%20you%20do%3F%22%2C%22message%22%3A%22What%20can%20you%20do%2C%20and%20which%20tools%20do%20you%20have%3F%22%7D%5D%7D%7D%2C%22oauth_config%22%3A%7B%22scopes%22%3A%7B%22bot%22%3A%5B%22app_mentions%3Aread%22%2C%22channels%3Ahistory%22%2C%22groups%3Ahistory%22%2C%22im%3Ahistory%22%2C%22chat%3Awrite%22%2C%22users%3Aread%22%2C%22assistant%3Awrite%22%5D%7D%7D%2C%22settings%22%3A%7B%22event_subscriptions%22%3A%7B%22bot_events%22%3A%5B%22app_mention%22%2C%22message.channels%22%2C%22message.groups%22%2C%22message.im%22%5D%7D%2C%22interactivity%22%3A%7B%22is_enabled%22%3Afalse%7D%2C%22org_deploy_enabled%22%3Afalse%2C%22socket_mode_enabled%22%3Atrue%2C%22token_rotation_enabled%22%3Afalse%7D%7D),
   pick your workspace, review the manifest and choose **Create**. (Or choose **Create New App → From a manifest** at
   [api.slack.com/apps](https://api.slack.com/apps) and paste `manifest.json`.) Rename the app and its bot as you like.
2. **Install it**: on the app's **Install App** page, choose **Install to Workspace** and allow it. Copy the **Bot User
   OAuth Token** (`xoxb-...`): that is `SLACK_BOT_TOKEN`.
3. **Make an app-level token** for Socket Mode: on **Basic Information**, under **App-Level Tokens**, choose **Generate
   Token and Scopes**, add the `connections:write` scope and generate it. Copy it (`xapp-...`): that is `SLACK_APP_TOKEN`.
   With Socket Mode the bridge dials out to Slack, so it needs no public address.
4. **Make the webhook trigger** in AgentRun, for the agent Slack should run, with `conversation: true` (each Slack
   thread is then one run). The console's **New webhook** page does not set `conversation` yet, so make it with the CLI:

   ```sh
   agentrun triggers create --body '{
     "name": "slack",
     "source": { "kind": "webhook", "conversation": true },
     "target": { "kind": "start_run", "agent_id": "YOUR_AGENT", "input": { "content": "A message from Slack follows; answer it." }, "max_cost_usd": 1 }
   }'
   ```

   The answer holds the trigger's `id` (`AGENTRUN_SLACK_TRIGGER`) and its `signing_secret` (`whsec_...`,
   `AGENTRUN_SLACK_TRIGGER_SECRET`). The secret is shown this once; if you lose it, rotate it on the trigger's page in
   the console. `max_cost_usd` caps each thread's run.
5. **Run the bridge**:

   ```sh
   export SLACK_BOT_TOKEN=xoxb-... SLACK_APP_TOKEN=xapp-...
   export AGENTRUN_SLACK_TRIGGER=... AGENTRUN_SLACK_TRIGGER_SECRET=whsec_...
   agentrun slack bridge
   ```

   `agentrun slack bridge` runs this package's `agentrun-slack` command against the AgentRun the CLI talks to, filling
   `AGENTRUN_BASE_URL` and `AGENTRUN_API_KEY` for it. Run `agentrun-slack` (or `npx @parcha/agentrun-slack`) directly and set
   those two yourself; the API key is one from **Settings → AgentRun API keys** in the console.
6. **Invite the bot** to a channel (`/invite @AgentRun`) and mention it there.

## In Slack

- **A mention starts a run.** The bot's text streams into the thread as the agent writes it; each tool call shows as a
  step with its status; the final answer ends the message. A run that fails says why, with a link to it in the console.
  A mention that waits more than a minute to start (the trigger's `max_active_runs` runs are all open) gets a "Queued"
  line, and its run shows in the thread once it starts.
- **A reply in the thread goes to the run**, with or without a mention: a steer while it works, the answer to its
  question, or a follow-up after it is done. A reply the run cannot take (it waits on an approval or its cap, or it was
  archived) is answered with a "Not delivered" line saying why, with a link to the run. A reply in a thread no mention
  started is ignored.
- **A question** the run asks is posted in the thread; reply to answer it.
- **An approval** the run waits on (a tool its agent's approvals ask about) is posted as a card with an **Open in
  console** button; approve or deny it there and the run goes on.
- **`!stop`** in the thread stops the run's current turn, after a bridge restart too. In a thread with no run it says
  there is nothing to stop.
- **Direct messages** reach the bot only from the users in `AGENTRUN_SLACK_DM_USERS`; each top-level DM starts a run.

The bridge ignores messages from bots (its own included), edits, and anyone outside the app's own workspace (a shared
Slack Connect channel's guests). Everything the agent writes is escaped before it is posted, so it cannot ping
anyone (`<!channel>`, `@here`, `<@U...>`) or post raw Slack markup; its Markdown is shown as Markdown.

## Settings

All from the environment; `agentrun-slack --help` lists them. A missing one is named with where to find it, and the
command exits 2.

| Variable | |
| --- | --- |
| `SLACK_BOT_TOKEN` | The Bot User OAuth Token (`xoxb-...`). |
| `SLACK_APP_TOKEN` | The app-level token (`xapp-...`, `connections:write`), for Socket Mode. |
| `SLACK_SIGNING_SECRET` | Instead of `SLACK_APP_TOKEN`: the app's signing secret (**Basic Information**), to take Slack's events over HTTP. |
| `AGENTRUN_SLACK_LISTEN` | HTTP only: `HOST:PORT` or `PORT` to listen on (default: port 3000 on this machine's loopback address only). |
| `AGENTRUN_BASE_URL` | Your AgentRun's address, as you open its console. `agentrun slack bridge` fills it. |
| `AGENTRUN_API_KEY` | An API key of that AgentRun. `agentrun slack bridge` fills it with the address. |
| `AGENTRUN_SLACK_TRIGGER` | The webhook trigger's id. |
| `AGENTRUN_SLACK_TRIGGER_SECRET` | That trigger's signing secret (`whsec_...`). |
| `AGENTRUN_SLACK_CHANNELS` | Optional: channel ids (comma separated) the bot answers in. Default: every channel it is in. |
| `AGENTRUN_SLACK_DM_USERS` | Optional: user ids (comma separated) that may DM the bot. Default: nobody. |
| `SLACK_API_URL` | Optional: Slack's Web API base, when it is not `https://slack.com/api/`. |

### Events over HTTP

With `SLACK_SIGNING_SECRET` in place of `SLACK_APP_TOKEN`, the bridge listens on `AGENTRUN_SLACK_LISTEN` and takes
Slack's events at `/slack/events` (and answers `GET /health`). Put it behind an HTTPS address Slack can reach, turn
**Socket Mode** off on the app's page, and set **Event Subscriptions → Request URL** to `https://YOUR_HOST/slack/events`.

## How it works

- Each Slack thread is one conversation, keyed `TEAM:CHANNEL:THREAD_TS`. A message is posted to the trigger's hook
  (`POST /v2/hooks/{trigger_id}`), signed with the trigger's secret, with `webhook-id` `slack-TEAM:CHANNEL:TS`, so a
  message Slack delivers twice is one firing. A mention or DM may open the thread's run; a plain reply only continues
  one (`opens: false`).
- The bridge reads the firing (`GET /v2/triggers/{trigger_id}/firings/{key}`) until it names its run, then follows the
  run's timeline (`GET /v2/runs/{id}/timeline`, server-sent events) into the thread.
- `!stop` reads the thread's conversation (`GET /v2/triggers/{trigger_id}/conversations/{key}`) and, while it is `open`,
  stops its run (`POST /v2/runs/{id}/stop`). A thread with no open run gets one line saying there is nothing to stop.
- The bridge keeps no thread's run, on disk or in memory: the trigger keeps it. After a restart, the next message in a
  thread reaches the thread's run, only what follows it is posted, and `!stop` stops the same run.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

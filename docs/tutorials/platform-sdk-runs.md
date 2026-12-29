# Report runs from an external platform

OpenClaw agents and scheduled jobs, Capy threads, and other externally executed agents can report their runs to AgentRun. Register an agent with `sdk: {runtime: "external", platform: "OpenClaw"}`, then report each run through the same three SDK-run calls the SDK wrappers use. The platform keeps executing the run with its own tools, credentials and schedule. AgentRun records the result, usage and tool calls, and shows the platform label in the console.

AgentRun never launches such an agent: `POST /v2/agents/{agent_id}/runs` is refused (409). Stop, cancel and follow-up requests through AgentRun are also refused (409); use the platform's own controls.

## Start a matching server

If you already have a server with a runner, use its API URL and token. For a local server, use Node 24.22.3 or newer, npm and pnpm 12.22.0. Clone [AgentRun](https://github.com/Parcha-ai/agentrun) and enter the checkout.

```sh
git clone --branch main --single-branch https://github.com/Parcha-ai/agentrun.git
cd agentrun
# With nvm: nvm install && nvm use
npm install --global pnpm@12.22.0 --ignore-scripts   # skip if you already have it
```

If the install of pnpm answers `EACCES`, npm may not write to your system's Node folder. Use the nvm line above, or install pnpm into a folder of your own: `npm install --global --prefix ~/.local pnpm@12.22.0 --ignore-scripts`, with `~/.local/bin` on your `PATH`.

From the checkout root:

```sh
pnpm install --frozen-lockfile
pnpm run build
node packages/serve/dist/cli.js
```

Leave the server running. The runner starts alongside it. In a second terminal, export `AGENTRUN_BASE_URL` (normally `http://127.0.0.1:7340/v2`) and `AGENTRUN_API_KEY` using the values printed at first start. On later starts, read the token from the indicated `.token` file. The console needs a sign-in in the browser, which the API token doesn't give: a fresh server prints a `Set your password:` link, and a server that has an owner asks you to sign in. For a backend you can also create a separate key in the console under **Settings → AgentRun API keys**. Enter a name, choose **Create key** and copy it while it is shown.

With learning on, configure a server model and its credentials under **Settings → API Keys → Model keys** before starting a run. The server checks these even for owner corrections alone. The example below uses learning Off. You need curl and Node.js in the reporting terminal, and no model key.

## Register the agent once

```sh
curl -sS "$AGENTRUN_BASE_URL/agents" \
  -H "Authorization: Bearer $AGENTRUN_API_KEY" -H 'Content-Type: application/json' \
  -d '{"definition": {"id": "nightly-digest", "name": "Nightly digest", "instructions": "Summarize the overnight feeds.", "sdk": {"runtime": "external", "platform": "OpenClaw"}, "learning": false, "tools": []}}'
```

Use `platform: "Capy"` for a Capy thread, or your own platform's label. No new runtime is needed for another platform. The label is required for `external`: 1–80 Unicode characters, with no leading or trailing whitespace, control characters or unpaired UTF-16 surrogates. It is preserved exactly, including case and interior spaces. Other SDK runtimes do not accept `platform`.

Each run must supply the registered runtime and platform label; a mismatch on a new idempotency key is refused (422). The run retains that label even if the agent's definition changes later.

## Report each run

1. **Start.** `POST /v2/agents/{agent_id}/sdk-runs` with an `Idempotency-Key` header (one per run; a retry with the same key and body returns the same run) and `{runtime: "external", platform, input, instructions, model?}`. The response holds `run_id`, a `token` scoped to that run, and the `learning` to apply. When learning is on, `learning.context` supplies the owner's corrections for the platform to apply; `learning.workflows` is empty for external sources. Reusing a key with a changed body, including its platform label, is refused (409).
2. **Events.** `POST /v2/sdk-runs/{run_id}/events` with the run token: `{sequence, events}`, sequences contiguous from 1, at most 100 events and 256,000 bytes of JSON per batch. Event types are `text`, `session` (the platform's own session or thread id) and `tool` (`started`, then `completed` or `failed`, with the same `id` and `name`). Each new batch, even `events: []`, extends the one-hour deadline to an hour from that batch, up to 24 hours from registration.
3. **Complete.** `POST /v2/sdk-runs/{run_id}/complete` with the run token: `{status: "completed" | "failed" | "cancelled", answer, session_id?, usage?}`. `answer` is required for every status; send `""` when there is no answer to report. Usage fields are `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens` and `cost_usd`, each optional. Set `evidence_complete: false` when some of the trace was not sent: the result is kept, and nothing is learned from it.

```sh
run=$(curl -sS "$AGENTRUN_BASE_URL/agents/nightly-digest/sdk-runs" \
  -H "Authorization: Bearer $AGENTRUN_API_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: job-2026-01-01" \
  -d '{"runtime": "external", "platform": "OpenClaw", "input": "Summarize the overnight feeds.", "instructions": "Summarize the overnight feeds."}')
id=$(printf '%s' "$run" | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).run_id')
token=$(printf '%s' "$run" | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).token')
curl -sS "$AGENTRUN_BASE_URL/sdk-runs/$id/events" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  -d '{"sequence": 1, "events": [{"type": "text", "text": "Read 3 feeds."}]}'
curl -sS "$AGENTRUN_BASE_URL/sdk-runs/$id/complete" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  -d '{"status": "completed", "answer": "Digest ready.", "usage": {"input_tokens": 1200, "output_tokens": 300}}'
```

External sources can receive the owner's corrections when learning is on. They do not receive or compile workflows: a start that carries `workflow_tools` or `workflow_adapters`, even an empty array, is refused (422) before any run is recorded. A platform label never grants a workflow bridge or managed execution capabilities.

For TypeScript, install the built client in your backend with `npm install /path/to/agentrun/packages/client` using the path to your checkout. Import the reporting helper from its learning subpath:

```ts
import { BackendLearningClient } from '@parcha/agentrun-client/learning';

const client = new BackendLearningClient({ agentId: 'nightly-digest', learning: false });
const session = await client.begin({
  runtime: 'external', platform: 'OpenClaw',
  input: 'Summarize the overnight feeds.', instructions: 'Summarize the overnight feeds.',
});
await session.event({ type: 'text', text: 'Read 3 feeds.' });
await session.complete({ status: 'completed', answer: 'Digest ready.' });
```

The helper can register a missing agent with the same runtime and platform. Do not supply a `workflows` bridge for an external source; the helper refuses it before making a request.

## What to send

Send only what you want stored in AgentRun. A reporter that runs inside a platform decides which sessions it reports and how much of each: for private conversations, report the run with its usage and send empty strings for the required `input`, `instructions` and `answer`, send no `text` events, omit tool payloads and set `evidence_complete: false`.

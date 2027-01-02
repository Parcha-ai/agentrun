# Give an agent tools

Your agent needs a service such as Sentry, GitHub or Slack. Connect the service as an MCP server in the console. Don't
install its CLI in the agent's box with a token. This page gives the order to try, how to give the agent the tools,
and how to let an unattended agent use them.

## Why the box has no credentials

An agent's shell commands run in a box. The box gets a fixed environment (`PATH`, `LANG`, `LC_ALL`, `TERM`, and
`TMPDIR` and `HOME` when set) and nothing from the server's environment. This is deliberate: an agent reads untrusted
text, such as issues, logs and web pages, and that text can tell it to print or send whatever it can reach. A token
kept in the box is a token the agent can leak.

The network does not make a token safe either. A sandbox (Docker, Daytona, Modal, E2B, Agent37 and most others) reaches only package
registries, GitHub and 1Password by default (`AGENTRUN_BOX_ALLOW` replaces that list). A desktop and Local Chrome reach the public
internet unless the server sets `AGENTRUN_BOX_ALLOW`, and a phone or a hosted browser is on its vendor's network.
Details: [Computers](../packages/serve/README.md#computers), under "What a computer reaches".

An MCP server's credential stays outside the box. AgentRun's runner holds it and calls the server for the agent. The
agent sees each tool's result, never the token. Every call passes the run's tool gate, so you decide which calls run,
wait for your approval, or are refused.

## The order to try

### 1. The service's own MCP server, with OAuth

Many services publish a hosted MCP server. Check the service's docs for its MCP address.

1. In the console, open **Settings → MCP servers** and add a server. Linear and Notion are listed as presets. fal (image, video and audio generation) has two presets: "fal (key)" with your fal key, and "fal (sign in)". fal bills your fal account, and a run counts each fal job at fal's price before it is sent, under its spend cap; a job it can't price is refused when the run has a cap. A template that needs fal links to the key one. A server whose model gateway (`AGENT_MODEL_BASE_URL`) serves fal's queue can give an agent the built-in `fal` tool instead: it runs on each run's own model key, so no fal key is saved anywhere. A server with no gateway runs the same tool on its own `FAL_KEY`, set where the server starts ([fal on the model gateway](../packages/serve/README.md#fal-on-the-model-gateway)).
2. Paste the service's MCP address and choose **Sign in with OAuth**.
3. Choose **Sign in**, and sign in on the service's page. Signing in saves the server: AgentRun lists its tools and
   keeps the tokens, sealed, and refreshes them. There is no separate Save.
4. Back in **Settings → MCP servers**, open the saved server's tool list and check it before you give any tool to an
   agent.

Only the owner's signed-in console session can save a credential; the API token cannot. If the service does not let
apps register themselves, the form asks for the client ID and secret of an OAuth app you create with that service.
Details: [Signing in with OAuth](../packages/serve/README.md#signing-in-with-oauth).

### 2. GitHub, through the built-in GitHub App

This needs an address GitHub can reach. Start AgentRun with `AGENTRUN_PUBLIC_URL` set to that address, then open the
console at that address. Without both, creating the App is refused before GitHub opens.

With no public address, use the **GitHub (token)** preset in **Settings → MCP servers** instead: a fine-grained personal
access token for the repositories it may use. AgentRun keeps that token, as it keeps any MCP server's credential, and it
never enters the box.

1. Open **Settings → GitHub** and press **Connect GitHub** to create the App. GitHub asks you to confirm it and to pick the repositories it may use.
2. Open **Settings → MCP servers**, add a server, and choose **GitHub App**. The address fills in as GitHub's hosted
   MCP server.
3. Enter a name, press **Preview**, then **Save**. The server stores no token.

At each run's start, AgentRun makes a GitHub token that lasts an hour and covers only the run's repository: the one a
GitHub trigger came from, or the first `https://github.com/<owner>/<repo>` in the run's input. A run that names no
repository the App is installed on gets its calls refused, in words. Details:
[GitHub triggers (Connect GitHub)](../packages/serve/README.md#github-triggers-connect-github).

### 3. Composio, for apps without their own MCP server

For an app such as Slack, open **Settings → MCP servers → Add from Composio**. Give your Composio API key, pick the
toolkit and the actions to grant, and save. The result is an ordinary MCP server, gated like any other. Walkthrough:
[Connect Composio tools and triggers](tutorials/composio.md).

### 4. Last resort: your own MCP server on this machine

Use this only when none of the above exists, and only on a machine you alone use: loopback is open to every program
on this machine.

1. Write a small MCP server that runs a fixed set of read-only commands. Don't expose a general shell.
2. Have it listen on `127.0.0.1` and require a bearer token you generate for it.
3. Start AgentRun with `AGENTRUN_MCP_ALLOW_LOOPBACK=1`. Without it, a `127.0.0.1` or `localhost` address is refused.
   Where AgentRun runs as a service, `agentrun service install --env AGENTRUN_MCP_ALLOW_LOOPBACK=1` saves it there and
   restarts it.
4. Add the server in **Settings → MCP servers**: enter a name and its `http://127.0.0.1:<port>/...` address, choose
   **Bearer token** and enter the token from step 2, then press **Preview** and **Save**.

The CLI's own credential then stays with your server, on this machine, and never enters the box.

## On AgentRun Cloud: find a tool in the catalog

AgentRun Cloud lists every tool your API key may grant in one catalog, `GET /v2/tools/catalog` (the hosted MCP server
has the same list as its `tools_catalog` tool). Each entry gives the `grant` to put in an agent's `tools`, where it
comes from (`source`), its `categories`, whether it runs now (`available`, with `unavailable_reason` when not) and its
price, or `price_unavailable` saying why it has none.

| `source` | What it lists |
| --- | --- |
| `builtin` | The server's own tools, such as `web_search` and `web_fetch` |
| `fal` | fal's generation models, granted as `fal` with the model's id in `tool_settings.fal.models` |
| `monid` | Monid's data provider endpoints, granted as `monid:<provider>/<endpoint>` |
| `composio` | The apps you connected through Composio |
| `contextforge` | The hosted data and research tools offered to your account (social networks, finance, legal, maritime and more), granted as `mcp:<server>/<tool>` |
| `custom` | Your own custom MCP and OpenAPI Connections, and your team's, never another team's; they run on the Connection's own credentials |

Filter with `source` (one or several, comma-separated), `q` (words every entry matches), `category` (one category,
whole, such as `social`) and `grant` (exactly one grant). Page with `limit` and `cursor`. A source still loading gives
`retry_after_s`: read the catalog again after that many seconds before deciding a tool is missing. A source not offered
to your account says `available: false`.

Put each `grant` in the agent's definition exactly as listed. A grant your key is not offered, or one that cannot run
for your account now, is refused with a 422 naming `definition.tools[i]`, and reading the agent back gives the same
grants you saved.

### Recipe: a social research agent

1. List the social tools, with `BASE` your workspace's API address and `TOKEN` its API key:

   ```sh
   curl -sS "$BASE/v2/tools/catalog?category=social&limit=100" -H "authorization: Bearer $TOKEN"
   ```

2. Pick the entries for the networks the agent watches. Prefer the `contextforge` entries, and your own `custom`
   Connections where they fit. Use Monid endpoints for other data, not for social networks. Skip an entry with
   `available: false`: its `unavailable_reason` says what it needs.
3. Create the agent with those grants in `tools`, beside `web_search` and `web_fetch` for pages the tools don't cover,
   and say in its instructions which accounts or topics it follows and what it returns.
4. Start one run by hand and read its result before you put the agent on a schedule.

## Never do this

- Put a long-lived token (a personal access token, an API key) in the box: in a file, a command or the agent's
  instructions. The agent, and any text it reads, can then use or leak it.
- Widen `AGENTRUN_BOX_ALLOW` so a CLI in the box can reach a service's API with a key. The list is for installing
  packages, not for calling services.

## Give the agent the server's tools

Saving a server gives no agent its tools, and neither do the permission settings below.

1. Edit the agent and go to its **Tools** step. Each saved server lists its tools there.
2. Tick the tools the agent needs, and save the agent. Its definition then names each one as `mcp:<server>/<tool>` in
   `tools`.

The save keeps each tool as the server listed it then. If the server changes a tool, save the agent again to pick up
the change. MCP tools run on agents on pi, claude-agent and codex, and in a workflow's `call` and `agent` nodes. For a
workflow, ticking under **Tools** isn't the way: choose the tool in the workflow's node, then allow it in the workflow's
editor under **App tools**. No one can approve a workflow's call, so a run is refused until its tools are allowed. A
read-only tool needs no allow where the server's **Allow reads** is on.

## Let an unattended agent use the tools

An MCP tool the agent has, with no setting, asks: the run stops with `input_required` and waits until you allow or deny
the call. That suits an agent you watch. For an agent on a trigger or a schedule, choose one:

- **Allow specific tools.** In the agent's tool settings, set `mcp:<server>/<tool>` (or `mcp:<server>/*` for a whole
  server) to `allow`. Keep writes on `ask` or `deny` where you can.
- **Allow reads.** Turn on **Allow reads** for a server in **Settings → MCP servers**. Tools the server marks as
  read-only then run without asking.
- **Never ask.** In the agent's editor, set **Approvals** to **Never ask (run unattended)** (`"approvals": "never"`).
  Every call that would ask runs instead. A tool set to `deny` and a template's pins still hold.

Settings reference: [Agents call a server's tools](../packages/serve/README.md#agents-call-a-servers-tools).

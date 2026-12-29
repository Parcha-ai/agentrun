---
name: agentrun-setup
description: Set up AgentRun in Cloud, locally or on a self-hosted server. Create a new agent at the chosen destination or deploy a local agent's instructions and portable text skills with the same harness and model, or connect existing local jobs. Reuse the person's choices and guide them to a verified agent and an optional first run. Use when asked to set up, install or try AgentRun.
---

# Set up AgentRun

AgentRun is an open-source platform for running agents: a console in the browser, runs that survive a restart, a
spend cap for any run that needs one, and agents that learn from their own runs. Get the person from this prompt to a
finished first run in about five minutes, with no Node install, no Terminal steps and no hunt for a key. Never ask for a
password, key or token in this chat, never print one, and never put one on a command line. Don't set `max_cost_usd` or
`--max-cost-usd` on an agent or a run unless the person explicitly requests a spending cap.

The person saves every secret (a model or tool key, an MCP server's token or headers, the webhook's secret, Slack's incoming-webhook URL, GitHub) in
the console; the API token you hold can't. Prepare everything else through the API or CLI. A secret write answers `403
forbidden` with `error.details.console_url`, the console's form with the rest filled in (or build it:
`<console address>/#/settings/mcp?add=<name>&auth=bearer`, adding `&url=<url>` only when no key or token is in the
URL). Give them that link and tell them to open it in their own browser, paste the secret there and save.

## How to ask

Reuse choices and permissions already given in this conversation; ask only for what is missing. For a new choice,
use a callable question tool. If you end the turn while a choice is unanswered, your final reply must contain
the question and every option. This applies even if the options already appeared in a tool or progress update.

- Claude Code: `AskUserQuestion`. If it is listed but not loaded yet, load it, then call it.
- Codex: use `request_user_input_async` when available. Set each question's `title` to the question and its
  `options` to an array with one string per choice. If only `request_user_input` is available in Plan mode, set
  `id`, `header`, and `question`, then pass the choices as `options` with a `label` and `description` for each.
  In normal Codex mode, if a question tool is missing or returns without a selection, finish the turn with
  the numbered question in your final reply.
- Cursor: `AskQuestion` ("Ask questions"). OpenCode: `question`.
- pi: `question` or `questionnaire` if an extension added one. Otherwise use the fallback.
- Any other host: its own ask tool (Gemini CLI and Copilot: `ask_user`; Hermes: `clarify`).

Each question is one sentence with a header of 12 characters or less and 2 or 3 options. Each option has a label of
1-5 words and a one-line description that states the cost or what happens. Put the option you recommend first and end
its label with "(Recommended)". Don't add an "Other" or "Skip" option; the tool adds a free-text answer. Ask one
question per call. Put two questions in one call only when neither answer changes the other.

When `request_user_input_async` is available in Codex, use this payload for the destination choice. Keep all
three options visible to the user. A call with only a title asks for free text.

```json
{
  "questions": [{
    "title": "Where should AgentRun run?",
    "options": [
      "AgentRun Cloud (Recommended) — AgentRun hosts it with usage billing.",
      "Deploy locally — Run the free software on this computer.",
      "Self host — Run it on a machine or hosting provider you choose."
    ]
  }]
}
```

**Text fallback.** Return the complete question and all options as your final answer and finish the turn.
Put each option on its own numbered line, recommended first. End with "Reply with a number." Then stop.
For the destination choice, use the exact final answer in step 2.

After a question tool call, wait for the person's answer. If they answer in free text, map it to a choice. If it
doesn't match one, answer it and ask again. Start the next step only after they choose.
Never answer a question for the person, and never pass a flag that answers one.

## Browser handoffs

Signup, sign-in and device authorization belong in the person's own browser. Give them a clickable link to the
chosen Console or the device verification URL; they open it and complete authentication themselves. Never open
these pages in Codex's cloud browser, another agent-controlled browser or a remote browser session. Do not use
browser automation or shell browser openers such as `open` or `xdg-open` for these steps. The same handoff applies
to credit claims, billing and secret-entry forms. Wait for authentication or required setup to finish before work
that depends on it; optional credit claims never hold up a confirmed build. After CLI authorization, verify the
saved login through the authenticated caller check below before creating or uploading an agent. A page opening
is not proof of a completed sign-in.

## 1. Look at this session

Before asking anything, run this. It only reads, and prints the names of the signals it finds, never their values:

```sh
uname -s
for name in CLAUDE_CODE_REMOTE CODESPACES GITPOD_WORKSPACE_ID SSH_CONNECTION DISPLAY WAYLAND_DISPLAY; do
  if [ -n "$(printenv "$name")" ]; then echo "set: $name"; fi
done
if [ -f /.dockerenv ] || [ -f /run/.containerenv ]; then echo "in a container"; fi
```

- `CLAUDE_CODE_REMOTE` (Claude Code's cloud sessions: on the web, in the desktop and mobile apps, and
  `claude --cloud`): a **hosted cloud session**. The person's browser can't open anything on its loopback, nothing
  forwards a port from it, and whatever is installed here is gone when the session ends.
- Linux in a container, with no `DISPLAY` or `WAYLAND_DISPLAY` and none of the signals below (a Codex cloud task
  looks like this): most likely a hosted sandbox too. Treat it as one.
- `CODESPACES`, `GITPOD_WORKSPACE_ID` (GitHub Codespaces, Ona) or `SSH_CONNECTION`: a remote machine. **This
  computer** works only through its port forward, or a tunnel they already use (`ssh -L`).
- macOS, or Linux with a display and none of the above: their own computer.

In a hosted cloud session or sandbox, say so first, in one or two sentences, before the questions below: AgentRun
installed here could not be opened from their browser, and its data and keys would vanish with the session.

## 2. Choose where it runs

Skip this question when the person already named a destination; reuse that server and sign-in. Otherwise ask:

Question tool, header `Run where`: "Where should AgentRun run?" Recommendation: AgentRun Cloud because it needs no
server to maintain.
- AgentRun Cloud (Recommended): choose your harness, model and compute; no keys required. Managed hosting with usage billing.
- Deploy locally: free software on this computer; model usage follows the model account you connect.
- Self host: run your own server on an always-on machine or a hosting provider you choose.

If using the text fallback, finish this turn with the following final reply and wait for a new user message.
Place any note about the current environment above the question in the same reply.

```markdown
Where should AgentRun run?

1. **AgentRun Cloud (Recommended)** — AgentRun hosts it with usage billing.
2. **Deploy locally** — Run the free software on this computer.
3. **Self host** — Run it on a machine or hosting provider you choose.

Reply with a number.
```

On **AgentRun Cloud**, continue with the Cloud section in step 3. Do not scan schedules or start a local server.
On **Self host**:

Question tool, header `Host`: "Where will you self-host AgentRun?"
Recommendation: My always-on machine because it reuses a server they control; choose Other providers if they have none.
- My always-on machine (Recommended): use your own machine and existing private network.
- Other providers: choose Railway or Render and deploy from your own account in the browser.

On **Other providers**:

Question tool, header `Provider`: "Which provider should host AgentRun?"
Recommendation: Railway because its deployment template completes setup in the browser.
- Railway (Recommended): use its deployment template; review the provider's current plan and price.
- Render: use its deployment template; review the provider's current plan and price.

Never infer a provider from a signed-in CLI.

For **Deploy locally** (the **This computer** steps below) or **My always-on machine**, retain the session check:
a hosted sandbox is temporary and its loopback is not reachable from their browser; a remote machine needs its
existing port forward. Explain that limitation before installing there.

For the local and self-hosted paths only:

Question tool, header `Scan`: "Do you already run Claude Code or Codex on a schedule? I can check this computer
read-only while AgentRun installs; it shows only where, when and which tool." Recommendation: Check because an
existing job can be the first run.
- Check (Recommended): reads cron, systemd timers, launchd jobs and CI workflows; changes nothing.
- I'll tell you: you name the job and its project folder; I don't look.
- No, start fresh: a new agent from a template, on a model you pick.

A provider CLI that is signed in, a deploy button, `render.yaml` or a README section is never a choice. Never create
a service on a provider the person did not name. For an existing server, check its advertised health endpoint
(`/health` on hosted Cloud, `/v2/health` on a local server) and `/v2/capabilities` before proceeding.

## 3. Start it where they chose

### AgentRun Cloud

Complete sign-in and device connection before the agent-creation choices. Reuse a working connection for the
chosen account and server. Credits belong inside the creation workflow after the exact agent plan is confirmed;
claiming an offer or adding funds is not a prerequisite for connecting the CLI.

1. **Sign in to the Console.** Give the person the [AgentRun](https://console.agentrun.ai/) link to open in their own
   browser and sign up or sign in themselves. Reuse the selected workspace unless they named another. For another
   hosted server, use its supplied Console throughout.
2. **Connect the CLI.** Check the command and complete device sign-in as described below. The person approves the
   device code for the intended workspace; the CLI saves the credential privately.
3. **Create or deploy an agent.** After verifying the connected workspace, continue with the appropriate path below.
   Offer relevant partner credits only as part of that agent's reviewed and confirmed plan. Account connection,
   plan confirmation, claiming an offer and starting paid work are distinct actions.

Check the installed CLI before reusing it. Read `~/.agentrun/bin/agentrun help` and confirm it lists `api`, `login`
and `template` with `import` and `apply`. Read `~/.agentrun/bin/agentrun login --help` only after `login` is listed,
and confirm it offers `--to` for device sign-in. Help checks need no credential or server request.

If the CLI is absent, cannot run or lacks these commands or the device sign-in option, install or upgrade only the
command with `curl -fsSL https://agentrun.ai/install | sh -s -- --no-start`, then repeat the help checks. Do not start a
local server or service for the Cloud path. If the installed release still lacks the required commands, stop the
CLI flow and direct the person to their chosen Console. Do not retry unsupported commands. Never request a token.

Set `BASE` to the chosen API address ending in `/v2` and use it on every request. A named preview or another server
stays that destination throughout.

Check the saved login with `~/.agentrun/bin/agentrun api GET /caller --base-url "$BASE"`. It works on CLI releases
that predate `whoami` and needs neither agent listing nor compute access. Use the authenticated response's
`workspace.id` and `workspace.name`. If you already ran `~/.agentrun/bin/agentrun whoami --base-url "$BASE"`,
its `caller.workspace` gives the same information when present. Health and public capabilities describe the server.
They cannot verify a login or its workspace.

If no credential is saved or the caller check rejects it as unauthenticated, run
`~/.agentrun/bin/agentrun login --to "$BASE"`, give the person the device sign-in link and wait for them to open it in
their own browser and approve it for the intended workspace. This connection is available before the workspace has
funds or claimed credits. Then repeat the authenticated caller check and use its returned workspace. Skip a separate
confirmation when it matches the person's choice. Resolve a mismatch before uploading or creating anything. If an older server refuses device
connection until funding, report that limitation and continue in its Console with the same creation or deployment
intent. For a named existing-agent deployment, review only that agent's selected configuration, use the shared
workflow's credit-only browser handoff, then return to the deployment recipe; never start a replacement build.
Do not send the person straight to Credits or keep generating replacement device codes. If `/caller` is unavailable or the workspace
cannot be verified, give the person that server's Console link to finish setup in their own browser. Cloud supplies
model access; never request a provider key or transfer a local model sign-in.

To choose an agent's tools on Cloud, read `~/.agentrun/bin/agentrun tools catalog --base-url "$BASE"`. Each entry's `grant`
goes in the agent's `tools` as it is. `--source fal --all` lists the fal models, and `--connected false` lists the app
toolkits whose account the person still has to connect (each entry's `connect` route, or the Console's Connections).
What Cloud serves, and how to fan one agent out over many inputs and combine the results, is on the
[Cloud page](https://github.com/Parcha-ai/agentrun/blob/main/docs/cloud.md).

Once connected, choose whether to create an agent or deploy one. Reuse an explicit choice already made: naming a
local agent and project selects deployment. Otherwise, before reading any local agent files:

Question tool, header `Cloud agent`: "Would you like to deploy an existing agent or create a new one?"
Recommendation: Deploy an existing agent because it reuses instructions and skills they already work with.
- Deploy an existing agent (Recommended): copy selected instructions and portable skills, keeping its harness and model.
- Create a new agent: describe its task and choose a Cloud harness, model and compute; no local setup needed.

For either choice, explain before confirmation: "Deploying makes this agent available in AgentRun. It does not
start a run." Do not start a task, test run, loop or schedule as part of deployment; a first run needs its own
explicit request.

#### Create a new agent

Go to the shared creation flow in step 7, keeping this verified account, workspace, Cloud destination and the
person's brief. The hosted helper reuses the native CLI's saved credential for this same server; no token needs to
be copied into chat or a second key created. Follow the shared questions, review the exact configuration, obtain
explicit plan confirmation, and then show relevant partner claims within that creation workflow. An unfunded
workspace can connect and plan; paid work retains its normal funding checks. Do not scan or copy local setup for a
new agent. After creation and the optional first-run choice, hand over in step 8; skip the deployment and local
setup recipes.

#### Deploy an existing agent

This path creates an ordinary Cloud agent from selected content. Keep the local setup unchanged. It copies the
instructions and portable text skills with their supporting text files, using the same harness and model. It does
not copy external tools, MCP connections, repository code, credentials, history, subagent definitions or schedules.
The new-agent choices do not override an existing agent's harness or model.

1. Reuse the selected local agent and project. If none was selected, ask which one to copy (free text, one plain message). Read only its instruction
   files, selected skills and the configuration fields needed to identify its harness and exact model; never read
   authentication files or transcripts. Map Claude Code to `claude-agent`, Codex to `codex`, and Pi to `pi`. Resolve
   a model alias to its explicit provider/model identifier; if that cannot be established, ask for the exact model (free text, one plain message) rather than guess.
   Other harnesses, or a model Cloud cannot run on that harness, stop this path; never substitute another.
2. Prepare a separate package folder containing `agent.md` and `skills/<name>/SKILL.md` plus each selected skill's
   supporting UTF-8 text files. Preserve those files' bytes and relative paths. A skill folder must match its
   front-matter `name`. Do not follow links outside the reviewed skill or include hidden files, executable scripts,
   binary assets or secrets. If a skill needs an omitted tool, subagent or file, explain the limitation before upload;
   do not silently rewrite it or call it portable. Keep the package within 256 files, 256 KiB per file and 1 MiB total.
   Over a limit, ask which content to leave out (free text, one plain message); never truncate or silently drop a file.
3. Give `agent.md` a new package name (lowercase letters, digits and dashes) and the selected instructions as its body.
   Fill the reviewed name, description and one exact harness into this manifest; only built-in file reading is granted:

   ```yaml
   ---
   name: <unique-package-name>
   version: 1.0.0
   description: <reviewed-description>
   harness: [<exact-harness>]
   tools: [read]
   computer: [none]
   ---
   <reviewed-instructions>
   ```

   Leave out model preferences, MCP, checkout, secrets, parameters, triggers and learning. The exact model is supplied
   in the apply request below. Review the destination workspace, harness/model, instruction text, skill names and a
   manifest of relative paths, byte counts and hashes with the person. Note that the package reader trims whitespace
   around the instruction body; compare the reviewed body after that trim, without changing the local file.
4. Confirm that the reviewed destination is the workspace verified at sign-in. If the destination changes, verify its
   login and workspace before uploading; do not send the package or the old server's credential to a different server.
5. Encode only the reviewed package as `package.json` with `files: [{path, encoding: "utf8", content}]`, in a private
   working folder outside the package. Keep the same verified `BASE` on every request.
   Once copying that content is authorized, store the package and retain its returned `template.id` and `template.sha`:

   ```sh
   ~/.agentrun/bin/agentrun template import --base-url "$BASE" --body @package.json
   ```

   Set `TEMPLATE_ID` from that response. Write `apply.json` with those reviewed values:

   ```json
   {"sha":"<returned SHA>","grants":[],"overrides":{"model":"<exact provider/model>"}}
   ```

   ```sh
   ~/.agentrun/bin/agentrun template apply "$TEMPLATE_ID" --base-url "$BASE" --dry-run --body @apply.json
   ```

   This reads the apply plan without creating an agent. The plan does not expose its resolved harness and model:
   `overrides.model` and the one-element harness list are required; `model.prefer` can fall back through a gateway.
   Stop on an unavailable harness/model or other blocker; do not change the model to make the plan pass.
6. At the deployment confirmation, repeat that this only makes the agent available in AgentRun and starts no run.
   If the person wants relevant partner credits for this agent, load the shared creation skill in step 7 with an
   explicit **credit-only handoff for this existing-agent deployment** and its reviewed instructions, harness,
   model, compute and tools. The shared workflow prepares and confirms its hosted plan before showing eligible
   offers. The native template dry-run above is not that hosted confirmation. Reuse the connected identity and
   exact configuration; never propose another agent or change it to advertise credits. Let the person complete
   normal browser claim controls, reread their status, and return here without choosing **Continue in Build**.
   Credit claims are optional; creating this reviewed agent does not require an up-front claim.
   After the person approves the reviewed copy and plan, create and retain a request UUID as `APPLY_REQUEST_ID`,
   then apply that same SHA and model once:

   ```sh
   ~/.agentrun/bin/agentrun template apply "$TEMPLATE_ID" --base-url "$BASE" --body @apply.json --idempotency-key "$APPLY_REQUEST_ID"
   ```

   Keep the returned agent ID and revision. An update of an agent this flow already created also sends its `agent_id`
   and freshly read `revision`; never overwrite an unrelated agent. A lost response is an unknown outcome: read the
   agent with GET if its ID is known, or inspect recent deployments in the Console if it is not. Stop if acceptance
   cannot be established. Do not repeat an uncertain import or apply blindly.
7. Set `AGENT_ID` and retain `REVISION` from the accepted apply. Before any run, read the saved agent:

   ```sh
   ~/.agentrun/bin/agentrun agents get "$AGENT_ID" --base-url "$BASE"
   ```

   Require the accepted revision and compare its definition's harness, exact model and instruction body with the
   review. Compare the complete `skills` inventory (`path`, `sha256`, `size_bytes`) with every reviewed skill file;
   its paths are relative to the package's `skills/` directory. These hashes verify the installed bytes without
   downloading them. Verify that its tools are only `read`, with no
   MCP, checkout or triggers added. Any mismatch, missing size/hash or run blocker stops the flow. Share a clickable
   link to the agent's existing Console page immediately after verification, before offering a first run, and say
   "Deployed to AgentRun; no runs started." Use the verified public Console URL, never an internal server address
   or a template's URL in place of the agent link. For requested external tools, open **Settings → Tools** on this
   same agent and use its connector and tool-selection controls. Configuration belongs in the agent's existing
   Settings; do not add a separate **Finish setup** or activation step, repeat the upload, or create another copy.
   When a later run is requested, verify that it can use the saved tools; a successful settings save alone does not
   prove tool access. Report an unavailable connection or tool as a setup issue instead of claiming it is ready.
8. Offer a first task using only the copied content. Run it only when requested, on the verified harness and model,
   with no invented spend cap. Check the connected credential's actual scopes and the workspace's funding before
   starting paid work. The key the CLI's device sign-in saved starts runs as well as deploying agents: run
   `~/.agentrun/bin/agentrun runs start "$AGENT_ID" --base-url "$BASE" --wait --timeout 600 --body '{"input":{"content":"<task>"}}'`.
   If its scopes do not allow starting runs, or the server refuses that start, open the agent page for the person to
   submit the task with **Run agent**; do not create a replacement key automatically. Follow the result and give the
   person the Console link and reported cost. When they want the agent to run on a schedule and send what it finds,
   follow [A report on a schedule](https://github.com/Parcha-ai/agentrun/blob/main/packages/agentrun/skills/agentrun-cli/references/scheduled-report.md) after that first run. Otherwise
   finish with the verified agent link. Cloud setup ends here: skip the local connection, history and model-key steps
   below. Do not enable learning or import further content without their request.

### Local or self-hosted setup

The installer and service startup can open a browser themselves. Before **you execute** any installer or service
install, start or restart command from this skill, pass `CI=1` to that command only, on every machine, even when
`DISPLAY` or `WAYLAND_DISPLAY` is set. For a pipeline, put it on the shell that runs the installer:
`curl -fsSL https://agentrun.ai/install | CI=1 sh`; for a service command, use
`CI=1 ~/.agentrun/bin/agentrun service install`. Keep the same prefix with additional flags or environment variables.
The command examples below show the manual form a person can run; add this prefix whenever you run them yourself.
This supported browser suppression also defaults anonymous telemetry off when no saved or supplied setting exists;
preserve an explicit telemetry setting and do not enable it as part of setup. Do not export `CI` for the whole session.

On **Check**, run the step 4 scan now, while AgentRun installs; it looks at this computer wherever AgentRun runs. On
**I'll tell you**, ask for the job and its folder (free text, one plain message), and bring it in at step 5.

On **This computer** or **My always-on machine**, before the start, ask once with the
question tool, header `Local reach`: "Do only you use that machine, and should its agents reach tools or a webhook
receiver on it?" Recommendation: Not now because it is the safer default and a restart adds it later.
- Not now (Recommended): runs and the webhook reach nothing local to it.
- Yes, only me: start the server with `AGENTRUN_MCP_ALLOW_LOOPBACK=1` and `AGENTRUN_WEBHOOK_PRIVATE_TARGETS=1` set.

On **Yes, only me**, once the installer has started AgentRun as a service, save both in it; it restarts with them and
keeps them: `~/.agentrun/bin/agentrun service install --env AGENTRUN_MCP_ALLOW_LOOPBACK=1 --env
AGENTRUN_WEBHOOK_PRIVATE_TARGETS=1`. Where it runs in the background instead, run `~/.agentrun/bin/agentrun stop`, then
the installer with both in front of `sh`. On `--vps`, which runs AgentRun in Docker, leave them off. Then check that
`/v2/capabilities` shows `on: true` for both under `switches`.

### This computer

First look for a server that already runs here: `AGENTRUN_BASE_URL` is set, or the server `~/.agentrun` records
answers, however it was started:

```sh
base=$(sed -n 's/.*"base_url": *"\([^"]*\)".*/\1/p' ~/.agentrun/.server.json 2>/dev/null | head -n 1)
[ -n "$base" ] && curl -fsS --max-time 3 "$base/health"
```

Reuse it rather than starting another. When `~/.agentrun/bin/agentrun` is missing, install the command alone, which
leaves that server running: `curl -fsSL https://agentrun.ai/install | sh -s -- --no-start`. Never overwrite, migrate
or delete a data folder. Otherwise run the installer:

```sh
curl -fsSL https://agentrun.ai/install | sh
```

It needs no Node.js and no sudo: it downloads its own Node.js into `~/.agentrun` and changes nothing else on the
machine. It starts AgentRun as a service of this user (launchd on macOS, systemd on Linux), which keeps running after
the terminal closes and starts again at login. Where there is no service manager, such as a container, it starts
AgentRun in the background and says so. Either way it returns once AgentRun answers and prints
`AgentRun is running at <address>`. In a person's own terminal the installer first offers the service, and the
default, No, runs AgentRun in the background instead. Its data is in `~/.agentrun`, and it takes the first free port
from 7340 on loopback. If it fails, read the lines it printed and explain the error without quoting a token. A person
running the manual installer on their own computer may get its setup page opened there. Your `CI=1` invocation prints
the link without opening a browser; give it to the person as described below.
Wait until they say the password is set; a request from here does not show that.

The command is now `~/.agentrun/bin/agentrun`. The installer adds `~/.agentrun/bin` to PATH in the shell's startup
file (`~/.zshrc`, `~/.bashrc`, `~/.bash_profile` on macOS, fish's `conf.d`, else `~/.profile`), which only a new
terminal reads. Tell the person a new terminal has `agentrun`, and in this session always write the full path.

To restart it, `~/.agentrun/bin/agentrun service restart`; `service stop` and `service start` stop and start it. Where
it runs in the background, `~/.agentrun/bin/agentrun stop` stops it and the installer line starts it again. A reused
server the installer did not start (`service status` shows no service, and there is no `~/.agentrun/agentrun.pid`) was
started some other way: ask how it runs (free text, one plain message), agree on when to stop it, and restart that same
service with its own settings; never stop it unasked.

### My always-on machine

The browser is on another device here, so the server needs the address that browser opens. Continue in a session on
that machine, or an SSH session they already use. With their OK, run
`curl -fsSL https://agentrun.ai/install | sh -s -- --tailscale`: it installs AgentRun as a service, shares it on their
own tailnet only (`tailscale serve`, never Funnel) and prints its `https://<machine>.<tailnet DNS name>/` address. When
Tailscale is missing or signed out, or Linux needs operator rights, it prints the steps and the command to run again;
pass them on, and never run `sudo` or `tailscale up` for them. It asks for a setup code: give them its page link (below).
When they already put the machine behind HTTPS of their own (their own `tailscale serve`, a reverse proxy), install
without `--tailscale`, then give the service that address: `~/.agentrun/bin/agentrun service install --port 7340
--public-url https://<name>/`, with the proxy pointing at port 7340. Where there is no service manager, stop the one
in the background (`~/.agentrun/bin/agentrun stop`) and have them start it in a terminal they keep open with
`~/.agentrun/bin/agentrun --no-open --port 7340 --public-url https://<name>/`.
On a Linux server they rent (Ubuntu or Debian, as root), run `curl -fsSL https://agentrun.ai/install | sh -s -- --vps`
instead. It runs AgentRun in Docker, gives its agents a shell, keeps it private the same way and prints the setup code.

### Other providers

- **Railway:** they open https://railway.com/deploy/agentrun-2 and deploy it from their own Railway account with one
  click. The template sets up the image, a volume at `/data` and a public domain, and makes the API token and the seal
  key for them. Never create the service yourself with a Railway CLI.
- **Render:** they open https://render.com/deploy?repo=https://github.com/Parcha-ai/agentrun and confirm the plan
  Render shows; it reads the repository's `render.yaml` (the published image, 1 CPU / 2 GB, a 10 GB disk).

### Open the setup page

Give the person the setup link with its code filled in. They open it in their own browser and set the owner
password themselves; follow the browser handoff above even when the client offers a browser or preview tool.

1. Reuse the setup link the installer returned. If it is missing, read the server's log privately
   (`journalctl --user -u <unit>`, `docker logs <container>`, the terminal it runs in): the newest
   `Set up this server: <address>/setup#code=<code>` (a server at a
   public address; the code fills in **Setup code**). With no such line, the server is on loopback and needs no code:
   the link is the console address followed by `setup`.
2. Send the clickable link for them to open. Do not run `agentrun open`, a shell browser opener or a client browser
   tool to open the setup page.
   When **This computer** is a remote machine (step 1's `SSH_CONNECTION`, Codespaces, Ona), AgentRun is on its
   loopback and their browser reaches it only through a port forward. Codespaces and Ona forward the port themselves.
   Over SSH, send the one command for their own computer, `ssh -o ExitOnForwardFailure=yes -L
   <local>:127.0.0.1:<port> <user>@<host>`, with this machine's port and a `<local>` port free on their computer (7340,
   unless an AgentRun of their own has it), then give them the link with `http://127.0.0.1:<local>/` in place of its
   address, keeping any `#code=...`. An always-on machine's tailnet or HTTPS address needs no forward. Never expose
   AgentRun any other way: no change to the machine's web server or reverse proxy (Traefik, nginx, Caddy; other apps
   share it), no new route, DNS name or firewall rule, and no `sudo`.
3. Explain that the page sets the owner password and wait for them to finish. A link with a code works **once** and
   **expires 30 minutes** after it was printed: give that clock time with its time zone when you can tell.

The setup link is not the API token: it works once and briefly, so it may be given to the person in chat.
Never the API token (`AGENTRUN_TOKEN`, or `.token` in the data folder). On Railway or Render, whose log you may not
read, give the person the console address and say where the value for **Setup code** is: they paste `AGENTRUN_TOKEN` there
themselves. On Railway, the service's **Variables** tab holds `AGENTRUN_TOKEN`, and on Render its **Environment** tab
does. An expired code: they press **Get a new code**, or you send `curl -sS -X POST "$CONSOLE_ADDRESS/v2/setup/code"`
(it never returns the code), read the newest line and give them its link. A server that answers that with 404 has no such button:
restarting it prints a new code.

## 4. Look for the agents they already run

On **Check**, run this as written. It reads cron, systemd timers (the system's and the person's own), launchd jobs and
the project's CI workflows, and reads the command each one runs, because a list of timers or launchd labels alone does
not show it.

```sh
name() { grep -oE '(^|[^A-Za-z0-9_.-])(claude|codex)([^A-Za-z0-9_.-]|$)' | grep -oE 'claude|codex' | head -n 1; }
{ crontab -l; cat /etc/crontab /etc/cron.d/*; } 2>/dev/null | awk '
  $1 ~ /^(@|[0-9*])/ && match($0, /(^|[^A-Za-z0-9_.-])(claude|codex)([^A-Za-z0-9_.-]|$)/) {
    n = ($1 ~ /^@/) ? 1 : 5; when = $1; for (i = 2; i <= n; i++) when = when " " $i
    print "cron: " when " " (substr($0, RSTART, RLENGTH) ~ /codex/ ? "codex" : "claude") }'
for scope in --system --user; do
  systemctl $scope list-timers --all --no-legend --plain 2>/dev/null | tr ' ' '\n' | grep '\.timer$' | while read -r timer; do
    unit=$(systemctl $scope show -p Unit --value "$timer")
    run=$(systemctl $scope show -p ExecStart --value "$unit" | name)
    when=$(systemctl $scope show -p TimersCalendar -p TimersMonotonic --value "$timer" | tr '\n' ' ')
    [ -z "$run" ] || echo "systemd $scope: $timer $run $when"
  done
done
for plist in ~/Library/LaunchAgents/*.plist /Library/LaunchAgents/*.plist /Library/LaunchDaemons/*.plist; do
  run=$(for key in Program ProgramArguments; do plutil -extract $key xml1 -o - "$plist"; done 2>/dev/null | name)
  [ -z "$run" ] || echo "launchd: $plist $run"
done
for workflow in .github/workflows/*.yml .github/workflows/*.yaml; do
  [ -f "$workflow" ] || continue
  run=$({ name; grep -oE 'uses:.*(claude|codex)[a-z-]*action' "$workflow" | grep -oE 'claude|codex'; } < "$workflow" 2>/dev/null | head -n 1)
  [ -z "$run" ] || echo "ci: $workflow $run $(grep -oE "cron: *['\"][^'\"]*['\"]" "$workflow" | tr '\n' ' ')"
done
```

For each job that runs Claude Code (`claude -p`) or Codex (`codex exec`) it prints where the job is, its schedule
and that one word. It counts the name only as a word of its own in the command a job runs, or as a Claude Code or
Codex action a workflow uses: a path, package or job that merely contains the name is not listed. The rest of the
command line stays on the machine, so a prompt, a key or an environment value written into a job is never returned
to you. For the same reason do not run a bare `crontab -l`, `systemctl cat` or `launchctl print`, or open a unit,
plist or script file. For how often a launchd job runs, read only its `StartInterval` and `StartCalendarInterval`
keys with `plutil -extract`.

A job that starts an agent through a wrapper script or an agent SDK program does not name it on its command line,
so the filter cannot see it. Before concluding that there are none, ask the person which of their jobs start
agents (free text, one plain message); do not open their scripts, prompts or transcripts to find out.

Show at most three finds, one line each: tool, schedule, where. Then, question tool, header `Agent`: "Which of these
should AgentRun run first?" Recommendation: the most recent find because its setup and sign-in still work. One option
per find, that one first and marked (Recommended), each described as "<tool>, <schedule>, <where>", then **Start
fresh** ("a new agent from a template; you pick its model next"). On a three-option tool, offer two finds; the third
can be named in the free-text answer. Nothing found, no job named, or **Start fresh**: go to step 6.

## 5. Bring in the agent they picked

1. **Connect it.** It keeps its own sign-in; connecting and importing need no model key. Ask which project folder the
   job runs in (free text, one plain message; never read it from the job). On this computer run
   `~/.agentrun/bin/agentrun native discover --project <folder>`, show what it found, then the same with
   `native connect --project <folder> --runtime claude-code` (or `codex`; `--agent NAME` or `--profile NAME` for the
   setup they pick). It prints the agent's id. When AgentRun runs elsewhere, connect from here with a one-use code from
   the console's **Connect agent → Another machine**, as `<console address>/skills/agentrun-serve/SKILL.md` says; the
   person types the code into the connector's own prompt, never into this chat.
2. **Import its recent history.** `~/.agentrun/bin/agentrun import --from claude-code --dry-run` (or `codex`)
   lists every session of that tool in this home, not only this job's; nothing leaves this computer. With their OK,
   stop the server (step 3), run it without `--dry-run`, and start the server again. Elsewhere, a one-use code with
   **Both** scope imports this project's history. Then give them the console's **Runs** address, where it now shows.
3. Question tool, header `First run`: "Run <agent> once through AgentRun now? It is a real run of that job: it may
   post or write wherever the job does." Recommendation: Run it now because one finished run shows the job working.
   - Run it now (Recommended): you give it a task next; I follow it to the end.
   - Not now: it waits in the console; nothing runs until you press Run.
4. On **Run it now**, ask for the task (free text, one plain message), then run `~/.agentrun/bin/agentrun runs start
   <agent id> --wait --timeout 600 --body '{"input":{"content":"<task>"}}'`. AgentRun caps no connected agent;
   its own plan bounds it. Go to step 8.

## 6. Connect a model

Reuse what the server has: when `~/.agentrun/bin/agentrun server capabilities` shows `models.ready` true, go to step 7.
Otherwise, on this computer, look read-only for a local model in Ollama: `ollama list` and `ollama show <tag>`
(`tools` under its capabilities). Never start a model download.

Question tool, header `Model`: "Which model should your first agent use?" Recommendation: Continue with ChatGPT
because it runs on the plan you already pay for, with no key to find.
- Continue with ChatGPT (Recommended): sign in with your ChatGPT plan in the console; no key.
- OpenRouter key: a key with a spend limit you set, pasted in the console.
- Local model: free, on this computer; offer it only when a model with tool calling is already pulled.

If they already run a LiteLLM or other OpenAI-compatible proxy, they answer **Model gateway** (the tool's free answer).

On **Continue with ChatGPT**, they open `<console address>/#/settings/keys` (Settings → Model keys), press **Continue
with ChatGPT** and sign in on OpenAI's page themselves. On a server that isn't this computer, the sign-in tab ends on a
page that won't load: they copy that page's whole address into the console. The sign-in is theirs alone.

On **OpenRouter key**, they open https://openrouter.ai/keys, create a key, set its credit limit (a few dollars is
plenty), and paste it into Settings → Model keys, never into this chat; it works without a restart. Claude Max, Ultra
and Team plans include monthly API credits: a key from the Claude Console organization linked to the plan, saved
there, runs the claude-agent harness on them (AgentRun Cloud included). Pro, Free and Enterprise plans don't.

On **Model gateway**, they open `<console address>/#/settings/keys` (Settings → Model keys), press **Use a model
gateway**, enter its address and key there (never in this chat), press **Test**, pick the default model from the list
it shows, and save; it works without a restart. Every model then goes to the gateway, not to a provider's key.

On **Local model**, only on this computer, Ollama must be running (`ollama serve`, or its app). AgentRun lists its
models itself, with no key, no gateway and no restart: with no model key saved, the first pulled model with tool calling
is the default, and each pulled model is in the console's model list as local (Ollama). A model without tool calling
takes its tools as text. Ollama models run on the pi harness alone, at $0, with no free-model request limit. The model
to suggest pulling on an Apple silicon Mac with 16 GB or more is
`inkling-2-mini` (it needs Ollama 0.40.17 or later); otherwise suggest `qwen3:8b`, or `qwen3:4b` with about 12 GB.
They pull it themselves. AgentRun looks
at Ollama's default address (port 11434 on the same computer) by itself only on one person's own server on their own machine (the installer's local start). A server
with a public address (`--tailscale`, `--public-url`), or more than one API token, lists Ollama only where `OLLAMA_HOST`
names it, the default address too. There, or where Ollama listens off its default address, the service takes its address as the ollama CLI does, and
restarts with it:

```sh
~/.agentrun/bin/agentrun service install --env OLLAMA_HOST=<host:port>
```

Where AgentRun runs in the background, run `~/.agentrun/bin/agentrun stop`, then the installer with it in front of
`sh`: `curl -fsSL https://agentrun.ai/install | OLLAMA_HOST=<host:port> sh`. A background start keeps only what that
line sets, so on **Yes, only me** (step 3) put `AGENTRUN_MCP_ALLOW_LOOPBACK=1 AGENTRUN_WEBHOOK_PRIVATE_TARGETS=1` in
front of `sh` too. Then confirm `models.ready` in the capabilities (an Ollama started after AgentRun shows within half
a minute), and on **Yes, only me** both switches `on: true` under `switches`.

Claude Code through a gateway they already run (LiteLLM, say): the server reads `ANTHROPIC_BASE_URL` and
`ANTHROPIC_API_KEY` (the gateway's key, or any placeholder when it adds its own) where it starts. A service takes
neither (`service install --env` refuses them), so this runs AgentRun in the background, until the machine stops. Where
it is a service, uninstalling drops what it was given, so before that they note it from its unit file
(`~/.config/systemd/user/agentrun.service`; on macOS `~/Library/LaunchAgents/ai.agentrun.server.plist`). Below, add
`--tailscale` after `--no-service` where `~/.agentrun/tailscale.json` exists, and put its `--env` variables and the
switches of step 3 in front of `sh`. The installer takes no `--data`, `--port` or `--public-url`: with their own, in
place of the `curl` command they run `~/.agentrun/bin/agentrun --no-open` with those flags, the same variables in front,
in a terminal they keep open. On a tailnet with their own `--data`, or a port other than 7340, leave the service as it
is. Otherwise run `~/.agentrun/bin/agentrun service uninstall` (the data stays). Then they run this in their own
terminal (bash or zsh), with their gateway's address for the example one, so the key stays out of this chat and off the
command line:

```sh
read -rs ANTHROPIC_API_KEY && [ -n "$ANTHROPIC_API_KEY" ] && export ANTHROPIC_API_KEY &&
curl -fsSL https://agentrun.ai/install | ANTHROPIC_BASE_URL='https://your-gateway.example' sh -s -- --no-service
```

The first line waits for the key or the placeholder, typed or pasted, then Enter. Enter alone installs nothing, and a
service uninstalled before it stays gone: they run the same command again and give the key. The gateway must take
Anthropic Messages at `/v1/messages`.

## 7. Create the first agent and run it

Use one guided creation workflow for Cloud, this computer and self-hosted servers. Reuse the destination, purpose,
inputs and choices already established. Do not replace an existing server or start a new local server to create on
another destination. Read the installed CLI's `skill --help`; if it is missing or has no `read`, install or upgrade
only the command with `curl -fsSL https://agentrun.ai/install | sh -s -- --no-start`, then check again. If the command
is still unavailable, explain that and offer the chosen server's Console; never silently change destinations.

Load the shared workflow only now:

```sh
~/.agentrun/bin/agentrun skill read --name agentrun-create
```

Read the returned immutable `path` and `references/coding-agent.md` beside it. Keep `bundle_sha256` for this task;
load the selected use-case skill using `skill read --name <skill-name> --revision <bundle_sha256>`. Check for a newer
installed release only at the beginning of a new task. Installing or reading these public instructions needs no
API credential and makes no server request.

Use the target's capabilities to select the adapter. `backend: "local"` means the local/self-hosted flow even when
its address is remote. `backend: "hosted"` or `hosted: true` identifies hosted support; conflicting signals need
clarification, not a guess. A hostname, saved key or model gateway does not identify the product. Confirm hosted
onboarding is actually available through its authenticated discovery before offering partner claims. Missing
credentials are not evidence of a local server. Keep the selected API base throughout.

Use the host's question tool for unresolved choices: suggested agents or a custom goal, input, output and required
access. Review the actual model, harness, compute and exact tools from this destination's catalog. Follow the
matching shared adapter for the concrete configuration and explicit confirmation. Local and self-hosted creation
uses its native API without hosted plan, credit, verification or billing steps. Hosted creation separates plan
confirmation, claims and creation; never claim credits for the person. If hosted personal access is unavailable,
use the chosen Console's browser continuation while retaining their brief and choices.

After creation, read the saved agent and report its title, description, model, harness, compute and Console link.
A plan or pending build is not a created agent. Use the question tool to offer an optional first run or stopping
here, unless a run was already requested. Creating an agent does not enable a schedule or start a run. For an existing-agent
credit-only handoff, return to that deployment's next step after the person's claim instead of creating another agent.

### Optional quick example

Use this local/native example only when the person explicitly chooses a minimal release-notes demo. Otherwise
continue with the agent chosen through the shared workflow above; do not substitute this example for their goal.

Check `agents list` first. Reuse a `release-notes` agent only when `agents get release-notes` shows this one, with no
tools; if another agent has that id, use the first free `release-notes-N` (N from 2) in both commands. Otherwise:

```sh
~/.agentrun/bin/agentrun agents create --body '{"definition":{"id":"release-notes","name":"Release notes","harness":"pi","tools":[],"instructions":"Write concise release notes from the changes you are given. Group them under Added, Changed and Fixed. Do not invent changes."}}'
```

With `"tools":[]` it needs no shell, so it runs at once with no container to start; keep the empty list.

Question tool, header `First run`: "Start the first run of release-notes now on <model>?" (the model from
`models.default`, and whether it bills their ChatGPT plan, a key or nothing). Recommendation: Run it now because it is
the fastest way to a finished result.
- Run it now (Recommended): I follow it to the end and give you the link to the finished run.
- Show me the agent: open it in the console; nothing runs until you press Run.

```sh
~/.agentrun/bin/agentrun runs start release-notes --wait --timeout 300 --body '{"input":{"content":"Write release notes: added CSV export to the runs page; fixed the date filter resetting after refresh; renamed workspace settings to Settings."}}'
```

If they want an agent to use a service such as Sentry, GitHub or Slack, follow [Give an agent tools](https://github.com/Parcha-ai/agentrun/blob/main/docs/connect-tools.md): connect it as an MCP server in the console and give the agent its tools, never a token in the box.

If they want an agent to run on a schedule and send what it finds ("every morning at 7, search the web for X and post
what's new to Slack or email me"), follow [A report on a schedule](https://github.com/Parcha-ai/agentrun/blob/main/packages/agentrun/skills/agentrun-cli/references/scheduled-report.md), writing `~/.agentrun/bin/agentrun` where it
writes `agentrun`.

## 8. Hand over

When no run was requested, show the saved agent and its configuration, link it in the Console, and state that no
run or schedule was started. Include any remaining setup before it can run. When a run was requested,
`runs start --wait` prints the run's `status`, `result.final_answer`, `cost.usd` and `console_url` once it ends: show
the answer, the cost and the `console_url` link. A run waiting on its cap (`status` `input_required`, `pending.kind`
`budget`) is theirs to raise in the console: link it. A failed run: show its `error`, and never retry silently.

For a server elsewhere, the commands above run from here with the command alone installed
(`curl -fsSL https://agentrun.ai/install | sh -s -- --no-start`), `--base-url <address>/v2` and its API token, which
the person saves in their own terminal with `~/.agentrun/bin/agentrun login --base-url <address>/v2` (it reads
standard input). Or they create and run the agent in the console.

When something doesn't work, at any step, run `~/.agentrun/bin/agentrun doctor` on the machine AgentRun runs on: it
checks the setup read-only and prints each problem with what to change (`--json` for you to read; exit 3 means no
server answers).

Report the console address, the agent link and any requested run's link and cost, the data folder where applicable,
`server.version` and any step still pending.
On this computer, say how it runs: as a service that starts again at login (`~/.agentrun/bin/agentrun service
uninstall` removes it and keeps the data), or in the background until the machine stops. Offer **Learning** (off by
default; turned on in the agent's **Learning** tab; reflection and grading add model usage). Don't turn on learning or
import more history unasked. Report whether anonymous telemetry is enabled; installation under `CI=1` defaults it
off unless explicitly configured. When enabled, it counts a random id, version and platform, never prompts, files
or keys. https://github.com/Parcha-ai/agentrun/blob/main/docs/telemetry.md explains the setting.

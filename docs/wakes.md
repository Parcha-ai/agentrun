# Wakes

A wake lets a run wait without working. The agent says when it wants to be called again, ends its turn and sleeps; when
the time comes, the same run goes on with the same conversation and the same files.

## When to use it

Use a wake when one job has to wait for something:

- an export, a build or a review that takes an hour
- a page or a number to look at again every few minutes until it changes
- a person's answer, with a reminder if none comes

Use something else when:

- **Every time is a new job.** A nightly report needs no memory of last night. Make a
  [schedule](../packages/serve/README.md#schedules), which starts a new run each time.
- **The wait is under a minute.** A wake is at least 60 seconds away.
- **You know what to send and when.** Send the run a message yourself.

## Who has it today

Wakes are part of the open-source server and are off until you switch them on. They work with every harness.

## The smallest example

This one needs no model key: a small script plays the model, so you see exactly what a wake does.

Make a folder and install AgentRun in it. That keeps the server and the commands on one version:

```sh
mkdir wake-demo && cd wake-demo
npm init -y
npm install @parcha/agentrun
```

Save this there as `reminder.mjs`. Its first turn sets a wake, its second one answers:

```js
export default function reply(context, faux) {
  const results = context.messages.filter((m) => m.role === "toolResult").length;
  const turns = context.messages.filter((m) => m.role === "user").length;
  if (results === 0) {
    const wake = { action: "set", reason: "Look whether the export is done.", in_s: 60 };
    return faux.message(faux.toolCall("wake", wake), { stopReason: "toolUse" });
  }
  return faux.message(turns === 1 ? "The export is still running. I look again in a minute." : "The export is done.");
}
```

Start the server with wakes on:

```sh
AGENTRUN_RUN_WAKES=1 npx @parcha/agentrun --data ./data --port 7340 --faux ./reminder.mjs
```

In a second terminal, in the same folder, make an agent that has the tool `wake`, and start a run. The first line names
your server. Without it, a CLI that is signed in to another server sends the commands there.

```sh
export AGENTRUN_BASE_URL=http://127.0.0.1:7340/v2
cat > agent.json <<'EOF'
{"definition": {"id": "watcher", "version": 1, "name": "Watcher",
  "instructions": "Say whether the export is done. While it runs, set a wake and end your turn.",
  "skills": [], "tools": ["wake"]}}
EOF
npx @parcha/agentrun agents create --data ./data --body @agent.json

npx @parcha/agentrun runs start watcher --data ./data --wait \
  --body '{"input": {"content": "Tell me when the export is done."}}' > out.json
node -p 'JSON.stringify(require("./out.json").wake, null, 2)'
```

The run has ended its turn and sleeps. Its `status` is `completed`, and `wake` says why it sleeps and until when:

```json
{
  "trigger_id": "trg_0123456789abcdef01234567",
  "why": "Look whether the export is done.",
  "at": "2027-01-01T01:36:09.000Z"
}
```

A minute later, read it again. It is the same run, its answer is "The export is done." and `wake` is gone:

```sh
npx @parcha/agentrun runs get --data ./data "$(node -p 'require("./out.json").run_id')"
```

The console shows a sleeping run as Resting, with the reason and the time.

## A real one

This agent watches a status page and stops by itself. It needs a model
([connect one](../README.md#run-locally-in-three-steps)), so stop the first server (Ctrl-C) and start it again without
`--faux`:

```sh
AGENTRUN_RUN_WAKES=1 npx @parcha/agentrun --data ./data --port 7340
```

```sh
cat > status.json <<'EOF'
{"definition": {"id": "status-watch", "version": 1, "name": "Status watch",
  "instructions": "Fetch https://www.githubstatus.com/api/v2/status.json with web_fetch. If the indicator is not none, set one wake that repeats every 300 seconds, until two hours from now, and end your turn with one sentence on what is wrong. Each time you wake, look again. Once the indicator is none, remove your wake and say what was wrong and for how long.",
  "skills": [], "tools": ["web_fetch", "wake"]}}
EOF
npx @parcha/agentrun agents create --data ./data --body @status.json
npx @parcha/agentrun runs start status-watch --data ./data --wait \
  --body '{"input": {"content": "Tell me when GitHub is well again."}}'
```

Three things in the instructions make it a good sleeper. Copy them:

1. **When to look again**, and for how long at most (`until`).
2. **What ends the job.** A repeating wake goes on until its `until`, or until somebody removes it.
3. **What to say each time.** The last words of a turn are what a person finds while the run sleeps.

## The kinds of wake

The agent calls the tool itself; you only write in its instructions what to wait for.

| To wake | The agent gives |
|---|---|
| once, after a while | `in_s`: seconds from now |
| once, at a time | `at`: a date and time with its offset |
| again and again | `every_s`: seconds between two times |
| on a calendar | `cron`, with `timezone` (UTC if left out) |
| when its pull request has news | `pull_request`: `repository` and `number` |
| when something happens at a connection | `connection`: `name` and `event`, with `until` |

Each needs a `reason`: the agent's note to itself, read back to it when it wakes. `{"action": "list"}` shows its wakes and
`{"action": "remove", "id": "..."}` takes one back.

The last two need more than the switch. A run in a workspace needs a
[launch hook](../packages/serve/README.md#runs-that-wake-themselves-agentrun_run_wakes1) for both: its host has the
GitHub App and hears of the connection's events. A run in no workspace hears of a pull request through a GitHub App
connected to your server, and can't wait on a connection. Such news can be missed, so let the agent set a time beside
it.

An agent that leads others hears of them by a wake too, which the server sets for it: see
[Tech leads and agent teams](tech-leads-and-teams.md).

## While it sleeps

- **You can write to it.** A message starts a turn at once. The wake stays set.
- **It can ask you something.** With a wake set, a question doesn't hold the run: the agent writes it as its last words,
  sleeps on, and takes your next message as the answer. Approvals and a reached spend cap do hold it.
- **You can take the wake back** in the console, or with `npx @parcha/agentrun triggers delete TRIGGER_ID`. The run sets
  none like it until you write to it again.
- **You can end it.** Stopping, cancelling, archiving or deleting the run ends its wakes.
- **The server may restart.** A wake is kept in the store. One that came due while the server was down comes once, when
  it is back.

## Settings

| Setting | What it does |
|---|---|
| `AGENTRUN_RUN_WAKES=1` | Switches wakes on. Set it on the server and on every runner, once all of them run a version that has wakes. Switch it off before you go back to an older one: wakes then stay in the store, and none comes. |
| `"tools": ["wake"]` | Gives the agent the tool. Without the switch it is left out, and the run can set no wake. |

With the switch on, a trigger of yours that sends a message to a run opens a completed run again too. On a server with a
launch hook it doesn't: there only a run's own wake does.

## Limits

- A wake is at least 60 seconds away, and so are two times of a repeating one.
- A run has at most 10 wakes at once. Those due together come as one message.
- A reason has at most 1,000 characters.
- A wake on a connection lasts 30 days at most. The run is told when it ends, and can set it again.
- Only the run's main agent can set a wake, not a subagent.

## What it costs while it rests

A sleeping run makes no model call and holds no computer of its own. Its files stay. What it installed outside its
folder, or left running, may be gone when it wakes. An agent set up with a computer it keeps (`computer.persistent`) is
the exception: that computer stays, and its provider may bill for it.

Each wake is a turn, and a turn costs what your model costs. Looking every five minutes is 288 turns a day, so choose the
longest gap that still serves you. A spend cap on the run holds over all its turns together and pauses the run when it is
reached. A run without a cap can wake itself too, so give a repeating one an `until` or a cap.

## When something is wrong

| You see | What it means | What to do |
|---|---|---|
| The agent says it will look again, and the run has no `wake` | The switch is off, or the agent lacks the tool | Start the server with `AGENTRUN_RUN_WAKES=1`, and name `wake` in its `tools` |
| `completed`, and no `wake` | It set none, or its last one has come | Say in its instructions when to set one |
| `wake_missed`, with a `reason` | A wake opened no turn; `reason` says why | Read the reason, then send the run a message to go on |
| `wake_held` | Its last turn was cut off, so its wakes wait for you | Send the run a message; the wake comes after your turn |
| It wakes for ever | A repeating wake with no end | Remove it, and ask for an `until` |

`npx @parcha/agentrun triggers list` shows every wake with its next time, and `triggers firings TRIGGER_ID` what became
of each time.

## Where it is in the code

- The tool: [`wake-tool.ts`](../packages/serve/src/wake-tool.ts) and [`wake-names.ts`](../packages/serve/src/wake-names.ts)
- Its limits and words: [`run-wakes.ts`](../packages/serve/src/run-wakes.ts)
- What a run says about its wakes: [`run-wake-view.ts`](../packages/serve/src/run-wake-view.ts)
- Every rule in full:
  [Runs that wake themselves](../packages/serve/README.md#runs-that-wake-themselves-agentrun_run_wakes1)

# Tech leads and agent teams

A tech lead is an agent whose run starts runs of other agents, its **workers**. It gives each one a task, rests while
they work, is woken when one has news, reads what came of it, and sends work back or finishes the job. Lead and workers
are ordinary runs: each has its own page, conversation, files and cost.

## When to use it

Use a team when a job splits into parts that can be done side by side, and somebody has to check that the parts fit:

- a tool and its tests
- one report for each market, and a summary of all
- the same change in several places

Use something else when:

- **Each step needs the one before it.** One agent does that better.
- **Explaining a part takes longer than doing it.** A worker knows only the task it was given.
- **You have a list, and nobody has to lead.** `agentrun team run` runs one agent over the lines of a file. Despite its
  name, it is not what this page is about.

## Who has it today

Teams are part of the open-source server and are off until you switch them on. They work with pi, Claude Code, Codex and
OpenCode.

## The smallest example

This one needs no model key: a small script plays both agents, a lead that starts two writers, and the writers. You need
Node 24.22.3 or newer.

Make a folder and install AgentRun in it. That keeps the server and the commands on one version:

```sh
mkdir team-demo && cd team-demo
npm init -y
npm install @parcha/agentrun
```

Save this there as `team.mjs`:

```js
const words = (m) => (typeof m.content === "string" ? m.content : m.content.map((part) => part.text ?? "").join(""));

export default function reply(context, faux) {
  const people = context.messages.filter((m) => m.role === "user");
  const team = (args) => faux.message(faux.toolCall("team", args), { stopReason: "toolUse" });
  if (!words(people[0]).includes("Lead this")) return faux.message("The page is written.");

  // What the tool answered in this turn.
  const turn = context.messages.slice(context.messages.lastIndexOf(people.at(-1)) + 1);
  const answers = turn.filter((m) => m.role === "toolResult").map(words);
  if (people.length === 1) {
    const name = ["north", "south"][answers.length];
    if (name) return team({ action: "start", agent_id: "writer", name, content: `Write the page about the ${name}.` });
    return faux.message("Two writers are at work. I go on when they have news.");
  }
  if (!answers.length) return team({ action: "list" });
  const open = JSON.parse(answers[0]).workers.filter((worker) => !worker.state.startsWith("ended"));
  return faux.message(open.length ? `Still waiting for ${open.map((worker) => worker.name).join(", ")}.` : "Both pages are written.");
}
```

Start the server with teams on:

```sh
AGENTRUN_RUN_WAKES=1 AGENTRUN_RUN_TEAMS=1 npx @parcha/agentrun --data ./data --port 7340 --faux ./team.mjs
```

In a second terminal, in the same folder, save two agents and start the lead. The first line names your server. Without
it, a CLI that is signed in to another server sends the commands there.

```sh
export AGENTRUN_BASE_URL=http://127.0.0.1:7340/v2
npx @parcha/agentrun agents create --data ./data --body '{"definition": {
  "id": "writer", "name": "Writer", "instructions": "Write the page you are asked for.", "tools": [] }}'
npx @parcha/agentrun agents create --data ./data --body '{"definition": {
  "id": "lead", "name": "Lead", "instructions": "Give each page to a writer. Say when all are written.",
  "tools": ["team"], "tool_settings": { "team": { "agents": ["writer"] } } }}'
npx @parcha/agentrun runs start lead --data ./data --body '{"input": {"content": "Lead this: two pages."}}'
```

Open the lead's run in the console. Its **Team** tab shows a tile for each writer. Within a minute the lead has
been woken once, and its last words are "Both pages are written."

Two things make an agent a lead: the tool `team`, and the list of agents its runs may start. Save the workers first: the
list takes only agents that exist.

## A real one

This pair writes a small tool and its tests side by side. The lead's instructions carry the method; change them for your
kind of work. It needs a model ([connect one](../README.md#run-locally-in-three-steps)) and a sandbox (Docker on your
machine will do), so stop the first server (Ctrl-C) and start it again without `--faux`:

```sh
AGENTRUN_RUN_WAKES=1 AGENTRUN_RUN_TEAMS=1 npx @parcha/agentrun --data ./data --port 7340
```

`engineer.json`:

```json
{
  "definition": {
    "id": "engineer",
    "name": "Engineer",
    "instructions": "You are an engineer in a team. Do the task you are given and no more. Write your files in your own folder and run them before you end. Last words: the names of your files, what you ran and what it said, and what is still open.",
    "tools": ["read", "write", "edit", "bash"],
    "approvals": "never"
  }
}
```

`tech-lead.json`:

```json
{
  "definition": {
    "id": "tech-lead",
    "name": "Tech lead",
    "instructions": "You are a tech lead. You plan, hand out and check; the engineers write.\n1. Settle the contract first: file names, what goes in, what comes out, what an error looks like. Put it whole into every task: an engineer sees its own task and nothing else.\n2. Start one engineer for each piece that can be done without waiting for another. Then end your turn: their news wakes you.\n3. When an engineer has ended, read its last words and save its files into your folder (read with path and save: true). Run them yourself: what an engineer says about its work is no proof.\n4. Something is wrong? Message the same engineer with what you ran and what you saw.\n5. When all of it runs together, put the finished files in out/ and say in a few lines what you checked and what is open.",
    "tools": ["team", "read", "write", "edit", "bash"],
    "tool_settings": { "team": { "agents": ["engineer"] } },
    "approvals": "never"
  }
}
```

`goal.json`:

```json
{
  "input": {
    "content": "Build a command-line tool for Node without any packages: `node count.mjs FILE` prints how many lines, words and characters a text file has, and `--json` prints the same as JSON. A file that is not there: exit code 1 and one line on stderr. One engineer writes the tool, another writes its tests (count.test.mjs, with node:test) from your contract alone. Hand in both files and a short README.md."
  }
}
```

```sh
npx @parcha/agentrun agents create --data ./data --body @engineer.json
npx @parcha/agentrun agents create --data ./data --body @tech-lead.json
npx @parcha/agentrun runs start tech-lead --data ./data --body @goal.json
```

In our run the lead wrote the contract, started both engineers and ended its turn. It was woken twice, once for each
engineer. It copied the files of both into its own folder, ran the tests against the tool, and handed in
`out/count.mjs`, `out/count.test.mjs` and `out/README.md`.

## What a lead can do

The tool `team` has five actions:

| Action | What it does |
|---|---|
| `start` | Starts a worker: an agent, a name you choose and a task. A name is used once in a team. |
| `list` | Names the agents it may start, and each worker with its state, its cost and the start of its last words. |
| `read` | One worker's last words, question, messages and file names. With `path`, the text of a file. With `save: true` as well, the file is copied to `team/<worker>/` in the lead's folder. |
| `message` | Writes to a worker. One at work reads it at its next step; one that has ended goes on with it. |
| `stop` | Ends a worker. |

A worker has half of the same tool: it lists its team, and writes to its lead or to another worker. It starts nobody.

**News.** The server wakes the lead when a worker ends, asks something or could not start. A worker that waits on a wake
of its own is news once it waits on none. The server gathers news for half a
minute, so that ends close together come as one wake. Once the last worker has ended, the wake comes within seconds. It
names the run and what happened; the lead reads the rest itself. You don't set this wake, and the lead needs no tool for
it. Give it the tool `wake` as well if it should also wake at a time of its own: see [Wakes](wakes.md).

**Questions.** While workers are open, the lead writes its question as its last words, and your next message is the
answer. A lead never answers a worker's question or approval. You do, on the worker's tile.

## What you control

- **Rights.** A worker never has more than its lead. A start is refused when the worker's agent has a tool, an MCP
  server, a repository, a model provider, another computer or a looser approval rule that the lead's run lacks. The
  refusal says which: `that agent has more rights than yours: the tool write.` Workers run on the lead's harness or pi.
- **Stop.** **Stop team** on the lead's page, or `runs stop` on the lead's run, stops the lead and all its workers, also
  while the lead rests. Your next message to the lead starts it again. A stopped worker goes on only when you write to it
  yourself. Archiving the lead doesn't stop its workers.
- **Money.** A spend cap is optional. If the lead has one, each start must name `max_cost_usd`, and it has to fit in what
  is left. The cap limits what the lead hands out. Its own work isn't reduced by theirs yet, so a lead and its workers
  together can cost up to twice the cap.

## Settings

| Setting | What it does | If unset |
|---|---|---|
| `AGENTRUN_RUN_TEAMS=1` | Switches teams on. Needs `AGENTRUN_RUN_WAKES=1`. Set both on the server and on every runner. | off |
| `AGENTRUN_TEAM_OPEN` | The most workers open at once, 1 to 30 | 5 |
| `AGENTRUN_TEAM_STARTS` | The most workers a lead starts in all, 1 to 60 | 20 |
| `"tools": ["team"]` | Gives the agent the tool | no tool |
| `"tool_settings": {"team": {"agents": […]}}` | The agents its runs may start, 1 to 20, never itself | it starts nobody |

## Limits

- A team sends at most ten messages for each start it may make: 200 by default.
- A run keeps the numbers it started with. A changed setting reaches later runs.
- A lead reads and saves text files of at most 256 KB, and saves at most 200.
- Only a run that no other run started can lead.

## What it costs while it rests

A resting lead makes no model call and holds no computer of its own, unless its agent is set up with one it keeps. Its
files stay. Each time it is woken is a turn, and a turn costs what your model costs. Its workers cost what their own runs
cost, and each one's page says how much.

## When something is wrong

| You see | What it means | What to do |
|---|---|---|
| A warning at the save that the agent lists no agent | `tool_settings.team.agents` is missing, so the lead starts nobody | Add the list |
| `There is no agent … here to start` at the save | The worker's agent doesn't exist yet | Save that one first |
| `5 workers are open, the most at once` | The team is full | Let one end, stop one, or raise `AGENTRUN_TEAM_OPEN` for later runs |
| `give max_cost_usd, since you have a cap` | The lead has a spend cap | Say in its instructions how much a worker may spend |
| The lead rests, and a worker waits | An approval, a cap or a sign-in waits for you. The lead hears of it once no other worker is at work | Settle it on the worker's tile |
| The lead says it waits for its workers, and all have ended | A wake opened no turn; the run's page says why | Read the reason, then send the lead a message |

## Where it is in the code

On the API, a lead's run says `team: {workers}` and a worker's says `team: {lead, name}`.
`npx @parcha/agentrun runs list --label started_by:RUN_ID` lists a lead's workers.

- The tool: [`team.ts`](../packages/serve/src/team.ts) and [`team-rows.ts`](../packages/serve/src/runner/team-rows.ts)
- What a worker may have: [`team-rights.ts`](../packages/serve/src/team-rights.ts)
- How a worker stands, and the lead's wake: [`team-workers.ts`](../packages/serve/src/team-workers.ts)
- The Team tab: [`TeamWall.tsx`](../apps/console/src/components/TeamWall.tsx)
- Each rule as a test: [`run-team.test.mjs`](../packages/serve/test/run-team.test.mjs)
- Every rule in full:
  [Runs that lead a team](../packages/serve/README.md#runs-that-lead-a-team-agentrun_run_teams1)

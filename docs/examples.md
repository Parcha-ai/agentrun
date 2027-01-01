# Runnable examples

The workflow examples below run on scripted models by default, with no key: they exercise the workflow and its plumbing, not model quality. The workflow examples use fictional inputs. Start with the [support example](#run-the-support-example). The separate [backend SDK learning examples](#backend-sdk-learning-live-opt-in) require explicit live execution.

![Support workflow: search for an answer, check it with Jev, and return it or ask an agent to investigate. Check the investigation before returning it or escalating for review.](assets/support-workflow.gif)

[View the static diagram](assets/support-workflow.svg)

## Run the support example

The workflow in the animation, from a checkout (Node 24.22.3 or newer, and npm):

```sh
git clone --branch main --single-branch https://github.com/Parcha-ai/agentrun.git
cd agentrun
# With nvm: nvm install && nvm use
npm install --global pnpm@12.22.0 --ignore-scripts   # skip if you already have it
pnpm install --frozen-lockfile
pnpm run build
pnpm run demo:support
```

If the install of pnpm answers `EACCES`, npm may not write to your system's Node folder. Use the nvm line above, or install pnpm into a folder of your own: `npm install --global --prefix ~/.local pnpm@12.22.0 --ignore-scripts`, with `~/.local/bin` on your `PATH`.

This runs the interpreter with scripted tools, Jev answers, and agent responses. It needs no API key and sends no customer replies. The command prints a report for each case:

| Request | Agent calls | Decision calls | Result |
| --- | ---: | ---: | --- |
| Reset a password | 0 | 1 | Return the help answer |
| Find an invoice | 0 | 1 | Return the help answer |
| Investigate a failed payment | 1 | 2 | Return the investigation answer |
| Payment still unresolved | 1 | 2 | Escalate for review |

```sh
pnpm run demo:support payment
pnpm run test:support
```

Try `pnpm run demo:support unresolved` to see an escalation. It exits with code `2`. The responses are scripted; changing a prompt does not change them. [Connect live Jev and your agent](support-quickstart.md) next.

## Research demo

From the built checkout, a scripted research workflow answers "Should our small team move its documentation from a wiki into the code repository?":

```sh
pnpm run demo
pnpm run eval:research
```

It plans subquestions, researches them in parallel, screens evidence, and writes a report. The evaluation checks six labeled cases with scripted responses. [Connect real Jev decisions and your agents](live-research.md).

## Every example

After `pnpm install --frozen-lockfile` and `pnpm run build`:

| Example | Run | What to change |
| --- | --- | --- |
| [Support answers](support-quickstart.md) | `pnpm run demo:support` | Connect your search tool and agent; check an answer before returning it. |
| [Virtual Board](../examples/board/README.md) | `node --test examples/board/virtual.test.mjs` | Check movement and mail cues on a simulated board. [Connect a device to a job](physical-devices.md). |
| [Physical thermometer](../examples/thermometer/README.md) | `node --test examples/thermometer-bridge.test.mjs` | Send live USB, Bluetooth or Wi-Fi readings to a temperature trigger. |
| [Typed research](authoring.md) | `pnpm run demo` | Reuse one research component across questions and stop when evidence is missing. |
| [Fill a web form with Browser Use](tutorials/monid-browser-use.md) | Start a run in the AgentRun console | Grant Browser Use through Monid and fill in and submit a public test form. Needs a server with a model configured and a Monid key; the calls cost money. |
| [Rank a list](../examples/rank-candidates.mjs) | `pnpm run demo:rank` | Score candidates against your brief, drop duplicates, cap each bucket, keep the top k; call it from another workflow. |
| [Check before acting](tutorials/check-before-acting.md) | `pnpm run demo:check` | A model reads an invoice; code checks the arithmetic and that every figure is printed; only a passing reading is posted, after one reread on a stronger model. |
| [Standalone TypeScript app](../examples/starter/README.md) | Follow the app's install steps, then `npm test` and `npm start` | Build outside this checkout with public package imports. |
| [Harness module](../examples/harness-module/README.md) | `pnpm run test:harness-module-example` | Add a harness to a server without changing it: your agent's facts, how it starts, and what no key fixes ([HARNESS.md](../HARNESS.md)). |
| [Stream ring router](../examples/stream-router/README.md) | `node --test examples/stream-router/router.test.mjs` | Take a Sandbar Stream voice ring's webhook (`signature: "stream"`) and let Jev route each note to none or one specialist, so a stray note costs one decision and no model request; its README names what AgentRun lacks for the rest. |
| [Clear the backlog, in Rex](../examples/rex-backlog/README.md) | `node --test examples/rex-backlog.test.mjs` | Nine coding agents (Claude Code, Codex and Pi) fix the issues of a small shop on GitHub, and a main agent starts, reviews, merges, pauses and cancels their work. You watch in the Rex terminal, as a timeline, an issue board or a grid of terminals. Needs an OpenRouter key, `gh`, Docker and the Rex 1.1 preview. |
| [Harness recipe: Google Antigravity](../examples/harness-recipe/README.md) | `pnpm exec agentrun harness install antigravity` | An outside ACP agent from its vendor's own release: Google's agy CLI pinned by sha512, the owner's own sign-in made by the agent, or a key handed under the name the agent reads ([HARNESS.md](../HARNESS.md#a-recipe)). |

The ranking example is a reusable workflow built from existing nodes, not a node of its own. A `sift` scores every candidate with a leveled question, and the continuous score in `<as>.answers[i].answers.<question>.score` orders them. Sorting, the minimum score, per-bucket quotas and the cut-off are a `code` step. A second `sift` over pairs finds near-duplicates among the best `consider` candidates, the only ones that can make the list. That costs `consider × (consider − 1) / 2` questions, so the caller chooses it. A long list needs no batching in the workflow: a `sift` over the host's per-request limits splits itself. `pnpm run demo:rank --live --input request.json` ranks your own list with Jev.

Each example includes a failure or uncertainty path. `pnpm run demo:support unresolved` and `pnpm run demo --no-evidence` exit with code `2` after escalation.

To connect models, follow [support integration](support-quickstart.md) or [research integration](live-research.md). Your application supplies tool permissions, credentials and cancellation. Scripted answers remain fixed when you edit a prompt.

## Backend SDK learning (live, opt-in)

Keep an existing backend agent's native SDK and tools while AgentRun checks learning for its next fresh request:

| Cookbook | Live example | What it verifies |
| --- | --- | --- |
| [Claude Agent SDK](tutorials/claude-sdk-learning.md) | [Release reporter](../examples/sdk-learning/claude.mjs) | The existing in-process MCP tool still executes; the owner's correction applies in a fresh session. |
| [Codex SDK](tutorials/codex-sdk-learning.md) | [Release reporter](../examples/sdk-learning/codex.mjs) | The existing native shell still reads a status file; the owner's correction is supplied to a fresh thread. |
| [SDK workflow learning via MCP](tutorials/sdk-workflow-learning.md) | [Claude](../examples/sdk-learning/workflow-claude.mjs) / [Codex](../examples/sdk-learning/workflow-codex.mjs) | A generated and checked workflow invokes the original tool callbacks on a fresh request with changed data; an Off control gets the same task. |
| [Vercel eve extension](tutorials/eve-learning.md) | [Existing eve release reporter](../examples/eve-learning/README.md) | Keep the original eve app and tools; compare owner corrections or compiled workflow reuse with a fresh Off control on the same agent. |

Follow the [setup and execution instructions](../examples/sdk-learning/README.md). These examples use real models only with `--live`, compare learning On with an Off control, and preserve the result for inspection in the console. They require this development checkout's client and server, plus the backend's existing SDK credentials and a configured server grading model.

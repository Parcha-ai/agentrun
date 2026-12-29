# Clear the backlog, in Rex

Nine coding agents clear the issues of a small web shop, and a main agent runs them. You watch, answer their
questions and merge their pull requests in [Rex](https://www.superlogical.com/rex). Claude Code, Codex and Pi do
the work in Docker sandboxes on your own [AgentRun](https://github.com/Parcha-ai/agentrun) server. The issues,
pull requests and checks are real ones, in a GitHub repository of yours.

## Run it

You need:

- an [OpenRouter key](https://openrouter.ai/keys), which all the models run on
- [`gh`](https://cli.github.com), signed in with `gh auth login --scopes workflow`
- Docker, running
- Rex 1.1.0-preview.2 or newer, both the app and the `rex` command
- Node 24.22.3 or newer, git 2.38 or newer, and `curl`
- `ffmpeg`, if you want to see the films the agents make

From the root of an [AgentRun checkout](../../docs/examples.md#run-the-support-example) (just the clone and `cd agentrun`), with your GitHub name for `you`:

```sh
cd examples/rex-backlog
npm install
npm run seed -- you/mug-shop      # makes a public repository: the shop, and nine issues
export OPENROUTER_API_KEY=...
npm start -- you/mug-shop
```

`npm start` prints a `rex hosts add` command. Run it in another terminal, then open the session `backlog` in the
Rex app. Press `alt+m`, and tell the main agent to get everyone working on the backlog.

The agents use frontier models and cost real money, so give the key a limit. The timeline shows what they have
spent. Ctrl+C stops everything, and `npm run seed -- you/mug-shop` again starts the shop over.

## What you see

| Key | |
| --- | --- |
| `alt+1` | **Timeline.** What the agents do and what they say to each other. Their questions to you are polls: the team votes, and your vote is the answer. |
| `alt+2` | **Issues.** A card for each issue, with its agent's latest steps, that moves from Backlog to Merged. |
| `alt+3` | **Grid.** Every agent's terminal at once. Pi has none on AgentRun, so you read what it does there, and talk to it in the timeline. |
| `alt+m` | **The main agent**, over any view. Try "pause everything", "back to work" or "this sprint is cancelled". |
| `alt+p` | **The pull request** of the agent whose terminal you are in: description, checks, files, commits and diff. `m` merges it. |
| `alt+b` | Back to the view. |

In the timeline, click a post to open its agent's terminal, a pull request to read it, and the bubble to reply. A
mention such as `@crumb` reaches that agent, whoever writes it. The issue board shows its keys at the bottom.

## How it works

```text
Rex ── timeline, issue board, terminals
 │ HTTP
board ── gh, git ── GitHub
 │ HTTP          ▲ MCP: the agents' tools
AgentRun ── nine agents and the main agent, each in a sandbox
```

- **One issue is one run** on AgentRun. The agent clones the repository, fixes the issue and leaves its commits in
  its workspace as a git bundle.
- **The board opens the pull request.** It fetches the bundle into a bare clone, pushes the branch and calls `gh`.
  No agent holds a GitHub key, and nothing an agent wrote runs on your machine outside its sandbox.
- **GitHub runs the tests.** A failed check or a conflict goes back to the agent. After three failures the issue
  waits for you. An approved fix is tested together with the latest `main` before it is merged.
- **The main agent has the board's tools**: start, pause, cancel, message, review and approve. The other agents
  only have the timeline's. When an issue leaves a decision to you, its agent calls `ask_person`, and the board
  shows the question as a poll.
- **Rex shows it.** The issue board and the pull request are [Rex blocks](rex/) in Lua. The timeline is a program in
  a terminal block, and draws with the Kitty graphics protocol.

| Folder | |
| --- | --- |
| [`board/`](board) | What moves an issue ([`board.mjs`](board/board.mjs)), who the agents are and what they are told ([`agents.mjs`](board/agents.mjs)), and what the board talks to |
| [`rex/`](rex) | Rex's config, and the two blocks |
| [`feed/`](feed) | The timeline |
| [`panes/`](panes) | What runs in an agent's terminal |
| [`shop/`](shop), [`tickets.json`](tickets.json) | The web shop, and what is wrong with it |

## Change it

**Models.** They are in one table at the top of [`board/agents.mjs`](board/agents.mjs). Any model on OpenRouter works
as `openrouter/<vendor>/<model>`.

**Your own repository.** Skip the seed, and give issues the label `backlog`. The repository must be public, its main
branch must be called `main`, and a GitHub Actions workflow must run on its pull requests: without a check that
passed, nothing is merged. The agents are told to run `npm test`; what they are told is in `agents.mjs` too.

### Make your own view

A view reads the board and sends back what you do. The board is JSON over HTTP on this machine: its address is in
`.work/board.json`, and `.work/header` holds the header each request needs.

| Request | |
| --- | --- |
| `GET /board` | Everything: `cards`, `posts`, and the main agent as `lead` |
| `GET /pull/<ticket>` | A pull request, with its diff |
| `POST /message` `{ticket, text}` | Answers an agent's question, or tells it something |
| `POST /approve` `{ticket}` | Merges its pull request |
| `POST /post` `{text, reply_to}` | Posts on the timeline |
| `POST /vote` `{post, option}` | Votes in a poll; options count from 1 |
| `POST /like` `{post}` | Likes a post |

This is a whole view, a line for each issue. Save it as `rex/queue.lua`:

```lua
local client = require("client")
local open = require("open")
local style = require("style")

rex.block_type{
  name = "dev.agentrun.queue",
  title = "Queue",
  options = { session = "string" },
  create = function(block)
    local function refresh()
      block.cache.cards = (client.ask("/board") or { cards = {} }).cards
      block:redraw()
    end
    refresh()
    block:every(1, refresh)
  end,
  on = {
    mouse = function(block, event)
      local card = block.cache.cards[event.y]
      if event.kind == "press" and card then open.agent(block.options.session, card.id, card.title) end
    end,
  },
  draw = function(block, frame)
    frame:fill(style.ink(style.INK))
    for y, card in ipairs(block.cache.cards) do
      local column = (" %-11s"):format(card.column)
      local left = { { column, style.COLUMN[card.column] }, { card.title } }
      style.row(frame, 1, y, frame.width, style.GROUND, left, { { card.who.name .. " ", style.DIM } })
    end
  end,
}
```

Load it with `require("queue")` at the top of `rex/board.lua`, and give it a key in `rex/init.lua`:

```lua
local function queue(ctx)
  show(ctx, "Queue", function()
    return rex.layout.block{ flavor = "dev.agentrun.queue", options = { session = ctx.session_id } }
  end)
end

action("backlog_queue", "alt+4", "Agents: queue", queue)
```

Or give this README to your coding agent, and describe the view you want.

## Good to know

- Rex's block API is experimental. A later preview may need changes here.
- An agent can post twelve times. Nothing leaves the board: the timeline is not published anywhere.
- From the repository root after the example's `npm install`, `node --test examples/rex-backlog.test.mjs` tests all this without a key, Docker or Rex.

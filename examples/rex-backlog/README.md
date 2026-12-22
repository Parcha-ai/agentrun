# Clear the backlog, in Rex

A live ticket board for [Rex](https://www.superlogical.com/rex) over your own AgentRun server, run by a main agent you talk to. The backlog is nine real bugs in a small shop, three each for Claude Code, Codex and Pi.

Each card is a small terminal: which agent has the ticket, on which model, and the last things it said and ran. The header counts the agents at work, and an amber tab says how many need you.

| Do this | To |
| --- | --- |
| Click a card, or Enter | Open its agent's terminal over the board. `alt+b` puts it away, and the agent goes on |
| Click a card's title, or `i` | Read the issue, and the fix once there is one |
| Click "needs you", or `n` | See only the cards that wait on you. Again shows them all; Tab goes through the filters |
| Click Answer, or `a` | Reply to the agent from its card |
| Click the main agent's line, or `alt+m` | Talk to the main agent |

The main agent floats over the board. `alt+m` puts it away and brings it back. Tell it:

- "Get everyone working on our backlog": every ticket gets an agent, and its card moves to In progress.
- "Pause everything": the agents stop and the cards go back to Backlog. "Back to work" carries them on where they were.
- "This sprint is cancelled": what is left is cancelled for good. Fixes already merged stay.

What happens in between:

- **One ticket is one run**, in its own Docker sandbox, on a copy of its ticket's file. The main agent is a run too, and the only one that can reach the others.
- **Needs you** means an agent asked you something, or its fix failed the check three times. The main agent asks you, and passes your answer on.
- **In review** means the fix passed the ticket's check and waits on a git branch of its own. The main agent reads it, then merges it or sends it back with what to change.
- **A card opens the real terminal**: Claude Code or Codex, on that run. Pi's terminal cannot open on a run yet, so a Pi card, like a finished one, opens the run's transcript.

The board needs Rex 1.1.0-preview.2. Rex's API for blocks is experimental and undocumented, so a later preview can break this example.

## Run it

You need Node 24.22.3 or newer, git, Docker, `curl`, the Rex 1.1 preview, and a key for Anthropic's and OpenAI's models (or a gateway that serves both). The agents spend real money: a backlog is ten short runs.

1. Start AgentRun. The main agent's tools are served by the board on this machine, which AgentRun reaches only when you allow it:

   ```sh
   npm install --global @parcha/agentrun
   AGENTRUN_MCP_ALLOW_LOOPBACK=1 agentrun
   ```

2. In a second shell, export the two `AGENTRUN_` lines it printed and start the board. It writes only in `.work/`, which it empties at each start:

   ```sh
   cd examples/rex-backlog
   node board.mjs
   ```

3. In a third shell, with the same two lines exported, start a Rex server for the board alone, so your own Rex config stays as it is:

   ```sh
   cd examples/rex-backlog
   rex server run --listen unix:///tmp/backlog.sock --state-dir .work/rex --config "$PWD/init.lua"
   ```

4. In another, open the board, then connect the Rex app to that server:

   ```sh
   S=$(rex -S unix:///tmp/backlog.sock new shop)
   rex -S unix:///tmp/backlog.sock do -s "$S" backlog
   ```

To run it again, stop the Rex server and the board, and start from step 2.

`BACKLOG_CLAUDE_MODEL`, `BACKLOG_CODEX_MODEL` and `BACKLOG_PI_MODEL` choose the models for step 2, as `provider/model`. Set one empty to use the server's own.

## Files

| File | What it does |
| --- | --- |
| `board.mjs` | The board: where each ticket is, the runs behind them, and the main agent's tools. `GET /board` is all a view needs |
| `backlog.mjs` | The shop's git side: checks a fix on a branch, merges it |
| `cards.lua` | One card: draw it, open its agent. Use it to arrange cards another way |
| `board.lua` | The Rex block: the lanes, the filters, the issue panel and the clicks |
| `init.lua` | The Rex config: loads the block, floats the main agent over it, adds `alt+m` and `alt+b` |
| `lead.mjs`, `follow.mjs` | The main agent's pane, and a run's transcript |
| `tickets.json`, `shop/` | The backlog, and the shop's code with one check a ticket. Point them at files of your own |

A fix is code an agent wrote, and its check runs on your machine, outside the sandbox. It runs under Node's `--permission`, which lets it read the shop and stops it writing files and starting programs. It does not stop network requests.

`node --test examples/rex-backlog.test.mjs` checks the tickets, the board and what may be merged, with no server and no Rex.

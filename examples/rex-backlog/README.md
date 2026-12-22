# Clear the backlog, in Rex

A full-screen ticket board for [Rex](https://www.superlogical.com/rex), drawn by a Rex block over your own AgentRun server. The backlog is eight real bugs in a small shop. Press `g`, and Claude Code and Codex clear it, four tickets at a time.

- **One ticket is one run.** Each agent works in its own Docker sandbox, on a copy of its ticket's file.
- **Enter opens the agent.** The real Claude Code or Codex terminal opens over the board, on the run that is working the ticket. `alt+b` puts it away and the agent goes on.
- **A question lights up its card.** Press `a` and answer it there.
- **Done is checked.** When an agent finishes, the board brings its file into the shop and runs the ticket's check. A fix that passes stays. One that fails is taken out and sent back to its agent with what failed, twice at most; after that the card is Blocked.

The board needs Rex 1.1.0-preview.2. Rex's API for blocks is experimental and undocumented, so a later preview can break this example. Blocks written in Lua take keys and no mouse clicks.

## Run it

You need Node 24.22.3 or newer, Docker, `curl`, the Rex 1.1 preview, and a key for Anthropic's and OpenAI's models (or a gateway that serves both). The agents spend real money: a backlog is eight short runs.

1. Start AgentRun, and in a second shell export the two `AGENTRUN_` lines it prints:

   ```sh
   npm install --global @parcha/agentrun
   agentrun
   ```

2. Prepare the shop, the two agents and the tickets. Everything it writes is in `.work/`, which holds your server's token in a file only you can read:

   ```sh
   cd examples/rex-backlog
   node backlog.mjs setup
   ```

3. Start a Rex server for the board alone, from the same shell, so your own Rex config stays as it is:

   ```sh
   rex server run --listen unix:///tmp/backlog.sock --state-dir .work/rex --config "$PWD/init.lua"
   ```

4. In another shell, open the board and attach to it:

   ```sh
   S=$(rex -S unix:///tmp/backlog.sock new shop)
   rex -S unix:///tmp/backlog.sock do -s "$S" backlog
   ```

   Connect the Rex app to that server, and press `g`.

To run it again, stop the Rex server and start from step 2.

## Files

| File | What it does |
| --- | --- |
| `board.lua` | The block: draws the board, starts the runs, opens the agents |
| `init.lua` | The Rex config: loads the block, adds the two actions and `alt+b` |
| `backlog.mjs` | `setup`, `land` (bring a fix in and check it) and `show` (what a finished agent did) |
| `tickets.json` | The backlog. Point it at files of your own |
| `shop/` | The shop's code, bugs included, and one check for each ticket |

A fix is code an agent wrote, and its check runs on your machine, outside the sandbox. It runs under Node's `--permission`, which lets it read the shop and stops it writing files and starting programs. It does not stop network requests.

`node --test examples/rex-backlog.test.mjs` checks the tickets and what may land, with no server and no Rex.

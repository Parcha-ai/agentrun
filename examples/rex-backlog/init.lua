-- A Rex config for the example alone: rex server run --config examples/rex-backlog/init.lua (see README.md).
local here = rex.fs.script_dir()
local work = os.getenv("BACKLOG_WORK") or here .. "/.work"
local cli = os.getenv("BACKLOG_CLI") or "agentrun"

rex.plugin{ name = "backlog", module = "board", env = { BACKLOG_DIR = here, BACKLOG_WORK = work, BACKLOG_CLI = cli } }

-- The board, with the main agent under it.
rex.action{ name = "backlog", title = "Open the backlog", run = function(ctx)
  local plan = rex.json.decode(rex.fs.read(work .. "/board.json"))
  local made = rex.call("session.new_window", { session_id = ctx.session_id, window_label = "Backlog",
    layout = rex.layout.block{ flavor = "dev.agentrun.backlog", options = { session = ctx.session_id } } })
  rex.call("session.new_split", { session_id = ctx.session_id, block_id = made.block_id, direction = "vertical", side = "after", ratio = 0.64, focus = true,
    layout = rex.layout.block{ flavor = "com.superlogical.terminal.shell", label = "Main agent", options = { command = { plan.node, here .. "/lead.mjs" }, shell = "none", env = { BACKLOG_WORK = work, BACKLOG_CLI = cli } } } })
end }

-- Puts an open agent away. Its terminal, and its run, go on.
rex.action{ name = "backlog_board", title = "Back to the board", run = function(ctx)
  local view = rex.call("session.view", { session_id = ctx.session_id })
  for _, w in ipairs(view.windows) do
    if w.window_id == view.active_window_id then
      for _, l in ipairs(w.layers) do
        if l.kind == "floating" and l.state ~= "minimized" then
          rex.call("session.set_layer_state", { session_id = ctx.session_id, layer_id = l.layer_id, state = "minimized" })
        end
      end
    end
  end
end }
rex.bind("alt+b", "backlog_board")

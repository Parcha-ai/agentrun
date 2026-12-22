-- A Rex config for the example alone: rex server run --config examples/rex-backlog/init.lua (see README.md).
local here = rex.fs.script_dir()
local work = os.getenv("BACKLOG_WORK") or here .. "/.work"

rex.plugin{ name = "backlog", module = "board", env = {
  BACKLOG_DIR = here, BACKLOG_WORK = work, BACKLOG_CLI = os.getenv("BACKLOG_CLI") or "agentrun",
} }

rex.action{ name = "backlog", title = "Clear the backlog", run = function(ctx)
  rex.call("session.new_window", { session_id = ctx.session_id, window_label = "Backlog",
    layout = rex.layout.block{ flavor = "dev.agentrun.backlog", options = { session = ctx.session_id } } })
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

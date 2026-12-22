-- A Rex config for the example alone: rex server run --config examples/rex-backlog/init.lua (see README.md).
local here = rex.fs.script_dir()
local work = os.getenv("BACKLOG_WORK") or here .. "/.work"
local cli = os.getenv("BACKLOG_CLI") or "agentrun"

rex.plugin{ name = "backlog", module = "board", env = { BACKLOG_DIR = here, BACKLOG_WORK = work, BACKLOG_CLI = cli } }

local function floating(ctx)
  local found, view = {}, rex.call("session.view", { session_id = ctx.session_id })
  for _, w in ipairs(view.windows) do
    if w.window_id == view.active_window_id then
      for _, l in ipairs(w.layers) do if l.kind == "floating" then found[#found + 1] = l end end
    end
  end
  return found
end
local function set(ctx, layer, state)
  rex.call("session.set_layer_state", { session_id = ctx.session_id, layer_id = layer.layer_id, state = state, focus = state == "normal" or nil })
end

local function main_agent()
  local plan = rex.json.decode(rex.fs.read(work .. "/board.json"))
  return rex.layout.block{ flavor = "com.superlogical.terminal.shell", label = "Main agent", options = { command = { plan.node, here .. "/lead.mjs" }, shell = "none", env = { BACKLOG_WORK = work, BACKLOG_CLI = cli } } }
end

-- The main agent, floating over the board. Again puts it away; it goes on.
local function lead(ctx)
  for _, l in ipairs(floating(ctx)) do
    if l.blocks[1].label == "Main agent" then return set(ctx, l, l.state == "minimized" and "normal" or "minimized") end
  end
  rex.call("session.new_layer", { session_id = ctx.session_id, bounds = { 0.2, 0.5, 0.6, 0.46 }, focus = true, layout = main_agent() })
end
rex.action{ name = "backlog_lead", title = "Talk to the main agent", run = lead }
rex.bind("alt+m", "backlog_lead")

rex.action{ name = "backlog", title = "Open the backlog", run = function(ctx)
  rex.call("session.new_window", { session_id = ctx.session_id, window_label = "Backlog",
    layout = rex.layout.block{ flavor = "dev.agentrun.backlog", options = { session = ctx.session_id } } })
  lead(ctx)
end }

-- Puts everything that floats away, the main agent too. Their terminals, and their runs, go on.
rex.action{ name = "backlog_board", title = "Back to the board", run = function(ctx)
  for _, l in ipairs(floating(ctx)) do if l.state ~= "minimized" then set(ctx, l, "minimized") end end
end }
rex.bind("alt+b", "backlog_board")
